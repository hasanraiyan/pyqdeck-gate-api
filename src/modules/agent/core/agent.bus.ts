import { EventEmitter } from 'node:events';
import type { RunEventBus, StoredAgUiEvent } from '@/modules/agent/core/agent.types';

/** Single-instance in-memory event bus for live SSE fan-out. */
export class InMemoryRunEventBus implements RunEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  publish(runId: string, event: StoredAgUiEvent): void {
    this.emitter.emit(`run:${runId}`, event);
  }

  subscribe(runId: string, handler: (event: StoredAgUiEvent) => void): () => void {
    const channel = `run:${runId}`;
    this.emitter.on(channel, handler);
    return () => {
      this.emitter.off(channel, handler);
    };
  }
}
