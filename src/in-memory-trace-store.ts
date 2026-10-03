import type { TraceRecord, TraceStore } from './types.js'

/** A {@link TraceStore} kept in memory. Unbounded; for tests and local use. */
export class InMemoryTraceStore implements TraceStore {
  private readonly sessions = new Map<string, Map<string, TraceRecord[]>>()

  async append(agentId: string, sessionId: string, records: readonly TraceRecord[]): Promise<void> {
    let agent = this.sessions.get(agentId)
    if (agent === undefined) {
      agent = new Map()
      this.sessions.set(agentId, agent)
    }
    agent.set(sessionId, [...(agent.get(sessionId) ?? []), ...structuredClone(records)])
  }

  /** A copy: changing it does not change the store. */
  async load(agentId: string, sessionId: string): Promise<TraceRecord[]> {
    return structuredClone(this.sessions.get(agentId)?.get(sessionId) ?? [])
  }
}
