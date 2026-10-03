import { describe, it, expect } from 'vitest'
import { InMemoryTraceStore, type TraceRecord } from './index.js'

const step = (agentId: string, sessionId: string, seq: number): TraceRecord => ({
  kind: 'step', agentId, sessionId, at: 0, runId: 'r', seq, step: `s${seq}`, outcome: 'ok', durationMs: 1, next: { kind: 'end' },
})

describe('InMemoryTraceStore', () => {
  it('returns every appended record in append order, and [] for an unknown session', async () => {
    // arrange
    const store = new InMemoryTraceStore()

    // act
    await store.append('ag', 's', [step('ag', 's', 0), step('ag', 's', 1)])
    await store.append('ag', 's', [step('ag', 's', 2)])

    // assert
    expect(await store.load('ag', 's')).toEqual([step('ag', 's', 0), step('ag', 's', 1), step('ag', 's', 2)])
    expect(await store.load('ag', 'other')).toEqual([])
  })

  it('keeps sessions and agents apart', async () => {
    // arrange
    const store = new InMemoryTraceStore()

    // act
    await store.append('a1', 's', [step('a1', 's', 0)])
    await store.append('a2', 's', [step('a2', 's', 0)])
    await store.append('a1', 't', [step('a1', 't', 0)])

    // assert
    expect(await store.load('a1', 's')).toEqual([step('a1', 's', 0)])
    expect(await store.load('a2', 's')).toEqual([step('a2', 's', 0)])
    expect(await store.load('a1', 't')).toEqual([step('a1', 't', 0)])
  })

  it('is not changed by mutating what load returned', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    await store.append('ag', 's', [step('ag', 's', 0)])
    const loaded = await store.load('ag', 's')

    // act
    loaded.push(step('ag', 's', 9))
    ;(loaded[0] as { step: string }).step = 'changed' // as: records are readonly in type only; the test checks a caller writing anyway

    // assert
    expect(await store.load('ag', 's')).toEqual([step('ag', 's', 0)])
  })
})
