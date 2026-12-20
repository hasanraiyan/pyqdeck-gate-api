import { AppError } from '@/common/errors/app-error';
import type { AgentDefinition } from '@/modules/agent/core/agent.types';

/** Central registry for pluggable domain agents. */
export class AgentRegistry {
  private readonly agents = new Map<string, AgentDefinition>();

  register(agent: AgentDefinition): void {
    this.agents.set(agent.id, agent);
  }

  has(id: string): boolean {
    return this.agents.has(id);
  }

  get(id: string): AgentDefinition {
    const agent = this.agents.get(id);
    if (!agent) {
      throw AppError.notFound(`Agent '${id}' is not registered`);
    }
    return agent;
  }

  list(): Array<{
    id: string;
    name: string;
    description?: string;
    allowedModes: string[];
    defaultMode: string;
  }> {
    return [...this.agents.values()].map((a) => ({
      id: a.id,
      name: a.name,
      ...(a.description ? { description: a.description } : {}),
      allowedModes: a.allowedModes,
      defaultMode: a.defaultMode,
    }));
  }
}
