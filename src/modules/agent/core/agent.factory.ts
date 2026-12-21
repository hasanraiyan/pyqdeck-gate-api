import { ChatAnthropic } from '@langchain/anthropic';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import type { BaseCheckpointSaver, BaseStore } from '@langchain/langgraph';
import { ChatOpenAI } from '@langchain/openai';
import { CompositeBackend, createDeepAgent, StateBackend, StoreBackend } from 'deepagents';
import { todoListMiddleware } from 'langchain';
import { env } from '@/config/env';
import { createAskUserQuestionTool } from '@/modules/agent/core/agent.ask-user';
import type { AgentDefinition, AgentRuntimeContext } from '@/modules/agent/core/agent.types';

/**
 * Resolves the chat model across supported providers:
 * - `google_genai`: native Google Gemini SDK
 * - `anthropic`: native Anthropic Claude SDK
 * - `openai`: OpenAI SDK with optional `AGENT_BASE_URL` for OpenAI-compatible gateways
 */
export function resolveChatModel(
  agent: Pick<AgentDefinition, 'provider' | 'model'>,
): BaseChatModel {
  const provider = agent.provider ?? env.AGENT_PROVIDER;
  const model = agent.model ?? env.AGENT_MODEL;
  const apiKey = env.AGENT_API_KEY;

  if (!apiKey) {
    throw new Error('AGENT_API_KEY is not configured');
  }

  if (provider === 'google_genai') {
    return new ChatGoogleGenerativeAI({
      model,
      apiKey,
      streaming: true,
    });
  }

  if (provider === 'anthropic') {
    return new ChatAnthropic({
      model,
      apiKey,
      streaming: true,
    });
  }

  return new ChatOpenAI({
    model,
    apiKey,
    streaming: true,
    ...(env.AGENT_BASE_URL ? { configuration: { baseURL: env.AGENT_BASE_URL } } : {}),
  });
}

/**
 * Builds a compiled Deep Agent graph for one run using:
 * - Short-term memory: `checkpointer` (`MongoDBSaver`) scoped to `thread_id`
 * - Long-term memory: `store` (`MongoBaseStore`) via `CompositeBackend`:
 *   - `/memories/` → `StoreBackend` scoped to `[agent.id, ctx.userId]` (default: `['/memories/AGENTS.md']`, read-write)
 *   - `/skills/`   → deferred to Phase 2 (read-only when enabled)
 * - Working scratchpad: `StateBackend` (never exposes the server's real disk)
 */
export function buildDeepAgentForRun(
  agent: AgentDefinition,
  ctx: AgentRuntimeContext,
  checkpointer: BaseCheckpointSaver,
  store?: BaseStore,
) {
  const model = resolveChatModel(agent);
  const tools = [
    ...agent.buildTools(ctx),
    ...(agent.enableAskUserQuestion ? [createAskUserQuestionTool()] : []),
  ];
  const subagents = agent.buildSubagents?.(ctx);
  const memoryPaths = agent.memoryPaths ?? ['/memories/AGENTS.md'];
  // const skillsPaths = agent.skillsPaths ?? ['/skills/']; // Deferred to Phase 2

  return createDeepAgent({
    model,
    systemPrompt: agent.systemPrompt(ctx),
    tools,
    ...(subagents && subagents.length > 0 ? { subagents } : {}),
    ...(agent.enableTodos ? { middleware: [todoListMiddleware()] } : {}),
    ...(agent.interruptOn ? { interruptOn: agent.interruptOn } : {}),
    checkpointer,
    ...(store
      ? {
          store,
          memory: memoryPaths,
          // skills: skillsPaths, // Deferred to Phase 2
          // permissions: [
          //   { operations: ['write'], paths: ['/skills/**'], mode: 'deny' },
          // ],
        }
      : {}),
    backend: (config) => {
      const stateBackend = new StateBackend(config);
      if (!store) return stateBackend;
      return new CompositeBackend(stateBackend, {
        '/memories/': new StoreBackend(
          { ...config, store: config.store ?? store },
          {
            namespace: () => [agent.id, ctx.userId],
          },
        ),
        // '/skills/': new StoreBackend( // Deferred to Phase 2
        //   { ...config, store: config.store ?? store },
        //   { namespace: () => [agent.id, 'skills'] },
        // ),
      });
    },
  });
}
