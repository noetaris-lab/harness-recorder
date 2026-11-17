import type { Observer, RunContext, StepContext, StepSettledEvent } from '@noetaris/harness'
import type {
  Level,
  PatchRecord,
  RecordedError,
  RecorderErrorInfo,
  RecorderOptions,
  RunEndRecord,
  RunStartRecord,
  StepRecord,
  TraceStore,
} from './types.js'
import { isPlainJson } from './plain-json.js'
import { createWriter } from './writer.js'

/** Buffer bound used when neither the option nor `HARNESS_RECORDER_MAX_BUFFERED` gives one. */
export const DEFAULT_MAX_BUFFERED = 10_000

/** An observer that records runs into a {@link TraceStore}. */
export interface Recorder extends Observer {
  /** Resolves once every record buffered now is written or failed. Never rejects. */
  flush(): Promise<void>
}

const LEVELS: readonly Level[] = ['off', 'trace', 'record']
const isLevel = (value: unknown): value is Level => LEVELS.includes(value as Level) // as: includes() only compares
const isBound = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0

/** The event core reports a debug session's `setState` with. */
const SET_STATE_EVENT = 'debug.setState'

/** Per top-level run: its resolved level and the next `seq`. */
interface RunEntry {
  readonly level: 'trace' | 'record'
  seq: number
}

/** A value as JSON, or why it has none. A copy taken now, so later in-place changes don't reach it. */
type Json = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string }

function toJson(value: unknown): Json {
  try {
    const text = JSON.stringify(value)
    return { ok: true, value: text === undefined ? undefined : JSON.parse(text) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** The keys of a branch step's update whose value is not plain JSON data. */
function nonJsonKeysOf(update: unknown): string[] {
  if (typeof update !== 'object' || update === null) return []
  return Object.entries(update).filter(([, value]) => !isPlainJson(value)).map(([key]) => key)
}

function recordedError(error: unknown): RecordedError {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, ...(typeof error.stack === 'string' ? { stack: error.stack } : {}) }
  }
  return { name: 'Error', message: String(error) }
}

function maxBufferedFrom(option: number | undefined): number {
  if (option !== undefined) {
    if (!isBound(option)) throw new RangeError(`maxBuffered must be an integer greater than 0, got ${String(option)}`)
    return option
  }
  const env = Number(process.env['HARNESS_RECORDER_MAX_BUFFERED'])
  return isBound(env) ? env : DEFAULT_MAX_BUFFERED
}

const warn = (error: unknown, info: RecorderErrorInfo): void => {
  console.warn(`[harness-recorder] ${info.kind} error${info.sessionId !== undefined ? ` (session ${info.sessionId})` : ''}:`, error)
}

/**
 * An {@link Observer} that records every top-level run into `store`, at the level `options.level`
 * picks for it when it starts. Hooks only copy what they need and queue it; writing happens in the
 * background and never blocks, slows or fails the run.
 */
export function createRecorder(store: TraceStore, options: RecorderOptions = {}): Recorder {
  const level = options.level ?? 'trace'
  if (typeof level !== 'function' && !isLevel(level)) throw new RangeError(`unknown recorder level ${JSON.stringify(level)}`)
  const onError = options.onError ?? warn
  const report = (error: unknown, info: RecorderErrorInfo): void => {
    try { onError(error, info) } catch { /* a failing sink must not reach the run */ }
  }
  const writer = createWriter(store, maxBufferedFrom(options.maxBuffered), report)
  const runs = new Map<string, RunEntry>()

  function levelOf(ctx: RunContext): Level {
    if (typeof level !== 'function') return level
    try {
      const picked = level(ctx)
      if (isLevel(picked)) return picked
      report(new RangeError(`level function returned ${JSON.stringify(picked)}`), { kind: 'level', sessionId: ctx.sessionId })
    } catch (err) {
      report(err, { kind: 'level', sessionId: ctx.sessionId })
    }
    return 'trace'
  }

  const base = (ctx: RunContext | StepContext) => ({ agentId: ctx.agentId, sessionId: ctx.sessionId, at: Date.now() })
  const pathOf = (ctx: StepContext) => (ctx.branchPath !== undefined ? { branchPath: [...ctx.branchPath] } : {})

  return {
    onRunStart(ctx) {
      if (ctx.branchPath !== undefined) return
      const picked = levelOf(ctx)
      if (picked === 'off') return
      runs.set(ctx.runId, { level: picked, seq: 0 })
      const record: RunStartRecord = {
        kind: 'run-start',
        ...base(ctx),
        runId: ctx.runId,
        level: picked,
        ...(options.version !== undefined ? { version: options.version } : {}),
        ...(ctx.requestId !== undefined ? { requestId: ctx.requestId } : {}),
        ...(ctx.resumedFrom !== undefined ? { resumedFrom: ctx.resumedFrom.runId } : {}),
        ...(ctx.branchedFrom !== undefined ? { branchedFrom: { sessionId: ctx.branchedFrom.sessionId, runId: ctx.branchedFrom.runId } } : {}),
        ...(ctx.continuedFrom !== undefined ? { continuedFrom: ctx.continuedFrom.runId } : {}),
      }
      writer.push(record)
    },

    onStepSettled(ctx, e: StepSettledEvent) {
      const run = runs.get(ctx.runId)
      if (run === undefined) return
      const content = run.level === 'record'
      let update: Partial<Pick<StepRecord, 'update' | 'updateError' | 'nonJsonKeys'>> = {}
      if (content && e.update !== undefined) {
        const json = toJson(e.update)
        update = json.ok ? { update: json.value } : { updateError: json.error }
        // Only a fork join needs these, so only a branch step's update is checked.
        const nonJsonKeys = ctx.branchPath !== undefined && ctx.branchPath.length > 0 ? nonJsonKeysOf(e.update) : []
        if (nonJsonKeys.length > 0) update = { ...update, nonJsonKeys }
      }
      let interrupt: Pick<StepRecord, 'interrupt'> = {}
      if (e.interrupt !== undefined) {
        let prompt: { prompt?: unknown; promptError?: string } = {}
        if (content) {
          const json = toJson(e.interrupt.prompt)
          if (!json.ok) prompt = { promptError: json.error }
          else if (json.value !== undefined) prompt = { prompt: json.value }
        }
        interrupt = { interrupt: { interruptId: e.interrupt.interruptId, ...prompt } }
      }
      const record: StepRecord = {
        kind: 'step',
        ...base(ctx),
        runId: ctx.runId,
        seq: run.seq++,
        step: ctx.stepName,
        ...pathOf(ctx),
        outcome: e.outcome,
        durationMs: e.durationMs,
        ...(e.signal !== undefined ? { signal: e.signal } : {}),
        next: { ...e.next },
        ...(e.error !== undefined ? { error: recordedError(e.error) } : {}),
        ...interrupt,
        ...(e.fork !== undefined ? { fork: { branches: e.fork.branches.map(b => ({ name: b.name, status: b.status, touchedKeys: [...b.touchedKeys] })) } } : {}),
        ...update,
      }
      writer.push(record)
    },

    onEvent(ctx, type, payload) {
      if (type !== SET_STATE_EVENT) return
      const run = runs.get(ctx.runId)
      if (run === undefined) return
      const patch = (payload as { patch: Record<string, unknown> }).patch // as: core reports setState as { patch }
      let values: Partial<Pick<PatchRecord, 'patch' | 'patchError'>> = {}
      if (run.level === 'record') {
        const json = toJson(patch)
        values = json.ok ? { patch: json.value as Record<string, unknown> } : { patchError: json.error } // as: the JSON copy of an object is an object
      }
      const record: PatchRecord = {
        kind: 'patch',
        ...base(ctx),
        runId: ctx.runId,
        seq: run.seq++,
        before: ctx.stepName,
        ...pathOf(ctx),
        keys: Object.keys(patch),
        ...values,
      }
      writer.push(record)
    },

    onRunEnd(ctx, e) {
      if (ctx.branchPath !== undefined) return
      const run = runs.get(ctx.runId)
      if (run === undefined) return
      runs.delete(ctx.runId)
      const record: RunEndRecord = {
        kind: 'run-end',
        ...base(ctx),
        runId: ctx.runId,
        signal: e.signal,
        durationMs: e.durationMs,
        ...('error' in e && e.error !== undefined ? { error: recordedError(e.error) } : {}),
      }
      writer.push(record)
    },

    flush: () => writer.flush(),
  }
}
