import type { AgentDefinition } from '@/modules/agent/core/agent.types';

/**
 * Generic, domain-agnostic assistant registered for verifying the Phase 1 Core
 * Agent Server end-to-end (streaming, reconnect/rejoin, cancel, memory, plans)
 * before designing domain-specific agents in Phase 2.
 */
export const generalChatAgent: AgentDefinition = {
  id: 'general-chat',
  name: 'General Assistant',
  description: 'Generic assistant for verifying AG-UI streaming, memory, and reconnects.',
  allowedModes: ['default'],
  defaultMode: 'default',
  enableTodos: true,
  enableAskUserQuestion: true,
  memoryPaths: ['/memories/AGENTS.md'],
  systemPrompt: () =>
    [
      'You are a helpful, concise AI assistant running on the PYQDeck Agent Core.',
      'Use Markdown clearly when formatting responses.',
      'Always write mathematical expressions using $...$ for inline math and $$...$$ for display math. Never use \\(...\\) or \\[...\\].',
      'When you need structured clarification from the user before proceeding (choices, numbers, booleans, or short inputs), call the ask_user_question tool instead of listing questions as plain text.',
      'When the user asks you to remember something across chats, save or update it in /memories/AGENTS.md using write_file or edit_file.',
      'When the user asks for a multi-step plan or checklist, you may use write_todos.',
    ].join('\n'),
  buildTools: () => [],
};
