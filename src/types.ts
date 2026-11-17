import type { RunContext, StepSettledNext } from '@noetaris/harness'

/** How much a run is recorded. `off`: nothing; `trace`: the path, no content; `record`: the path plus every step's update. */
export type Level = 'off' | 'trace' | 'record'

/** An error as recorded: the parts of an `Error` that survive JSON. */
export interface RecordedError {
  readonly name: string
  readonly message: string
  readonly stack?: string
}

interface RecordBase {
  readonly agentId: string
  readonly sessionId: string
  /** `Date.now()` when the record was made. */
  readonly at: number
}

/** A top-level run started. */
export interface RunStartRecord extends RecordBase {
  readonly kind: 'run-start'
  readonly runId: string
  readonly level: 'trace' | 'record'
  readonly version?: string
  readonly requestId?: string
  /** The runId this run resumes. */
  readonly resumedFrom?: string
  readonly branchedFrom?: { readonly sessionId: string; readonly runId: string }
  /** The runId of the previous turn this run continues. */
  readonly continuedFrom?: string
}

/** One settled step (from `onStepSettled`). */
export interface StepRecord extends RecordBase {
  readonly kind: 'step'
  readonly runId: string
  /** Position in the run, shared with patch records; counts from 0. */
  readonly seq: number
  readonly step: string
  readonly branchPath?: readonly string[]
  readonly outcome: 'ok' | 'error' | 'interrupt' | 'stopped'
  readonly durationMs: number
  readonly signal?: string
  readonly next: StepSettledNext
  readonly error?: RecordedError
  /** `prompt` only at level `record`; `promptError` when it could not be serialized. */
  readonly interrupt?: { readonly interruptId: string; readonly prompt?: unknown; readonly promptError?: string }
  readonly fork?: {
    readonly branches: readonly { readonly name: string; readonly status: 'done' | 'paused'; readonly touchedKeys: readonly string[] }[]
  }
  /** The step's update as JSON, only at level `record`. */
  readonly update?: unknown
  /** Why `update` is missing although the step had one. */
  readonly updateError?: string
  /**
   * On a fork branch's step: the keys of its update whose value is not plain JSON data (it changes
   * in a JSON round trip, or cannot be written at all). The loop keeps no list of updates for such
   * a key in that branch, and a join folds the branch's whole value of it.
   */
  readonly nonJsonKeys?: readonly string[]
}

/** State set by hand in a debug session, applied before step `before` (overwrite, no reducers). */
export interface PatchRecord extends RecordBase {
  readonly kind: 'patch'
  readonly runId: string
  readonly seq: number
  readonly before: string
  readonly branchPath?: readonly string[]
  readonly keys: readonly string[]
  /** The values as JSON, only at level `record`. */
  readonly patch?: Record<string, unknown>
  readonly patchError?: string
}

/** A top-level run ended. */
export interface RunEndRecord extends RecordBase {
  readonly kind: 'run-end'
  readonly runId: string
  readonly signal: string
  readonly durationMs: number
  readonly error?: RecordedError
}

/** Records are missing here: dropped because the buffer was full, or lost in a failed write. */
export interface GapRecord extends RecordBase {
  readonly kind: 'gap'
  readonly dropped: { readonly bufferFull: number; readonly storeError: number }
}

export type TraceRecord = RunStartRecord | StepRecord | PatchRecord | RunEndRecord | GapRecord

/** Where recorded traces are kept, per (agentId, sessionId). */
export interface TraceStore {
  /** Append in order. All records belong to the given session. The recorder never has two appends in flight for one session. */
  append(agentId: string, sessionId: string, records: readonly TraceRecord[]): Promise<void>
  /** Every record of the session in append order; `[]` for an unknown session. */
  load(agentId: string, sessionId: string): Promise<TraceRecord[]>
}

/** What failed, for {@link RecorderOptions.onError}. */
export interface RecorderErrorInfo {
  readonly kind: 'store' | 'level'
  readonly sessionId?: string
}

export interface RecorderOptions {
  /** A level for every run, or a function picking one when each top-level run starts. Default `'trace'`. */
  readonly level?: Level | ((ctx: RunContext) => Level)
  /** Written on every run-start (e.g. a git SHA), so playback can tell when the code changed. */
  readonly version?: string
  /** Records buffered at most, over all sessions, in flight included. Default: `HARNESS_RECORDER_MAX_BUFFERED`, else {@link DEFAULT_MAX_BUFFERED}. */
  readonly maxBuffered?: number
  /** Called when a store write fails or the level function fails. Default `console.warn`. */
  readonly onError?: (error: unknown, info: RecorderErrorInfo) => void
}
