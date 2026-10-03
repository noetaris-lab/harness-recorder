import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { encodeId } from './encode-id.js'
import type { TraceRecord, TraceStore } from './types.js'

export interface LocalFileTraceStoreOptions {
  /** Directory holding one sub-directory per agent. Created on the first append if missing. */
  readonly dir: string
}

/**
 * A {@link TraceStore} writing `{dir}/{agentId}/{sessionId}.jsonl`, one record per line. Ids are
 * encoded with the same rule as `LocalFileSessionStore`, so any id maps to its own file inside
 * `dir`. No locking: one process per directory.
 */
export class LocalFileTraceStore implements TraceStore {
  private readonly dir: string

  constructor(options: LocalFileTraceStoreOptions) {
    this.dir = options.dir
  }

  async append(agentId: string, sessionId: string, records: readonly TraceRecord[]): Promise<void> {
    if (records.length === 0) return
    await mkdir(join(this.dir, encodeId(agentId)), { recursive: true })
    await appendFile(this.filePath(agentId, sessionId), records.map(r => JSON.stringify(r) + '\n').join(''))
  }

  /**
   * Every record in append order; `[]` when the session has no file. A last line that does not
   * parse is a write cut short by a crash and is skipped; a broken line anywhere else rejects.
   */
  async load(agentId: string, sessionId: string): Promise<TraceRecord[]> {
    let content: string
    try {
      content = await readFile(this.filePath(agentId, sessionId), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [] // as: fs errors are ErrnoException at runtime
      throw err
    }
    const lines = content.split('\n').filter(l => l.length > 0)
    const records: TraceRecord[] = []
    for (const [i, line] of lines.entries()) {
      try {
        records.push(JSON.parse(line) as TraceRecord) // as: each line was written by append() from a TraceRecord
      } catch (err) {
        if (i === lines.length - 1) break
        throw err
      }
    }
    return records
  }

  private filePath(agentId: string, sessionId: string): string {
    return join(this.dir, encodeId(agentId), `${encodeId(sessionId)}.jsonl`)
  }
}
