import { afterEach, beforeEach, expect, jest, test } from 'bun:test'

import { countHealth, setHealthEnabled } from '../src/client/health.ts'
import { statsLookup } from '../src/client/player-stats.ts'
import { connectSquad } from '../src/client/squad.ts'
import { POLL_MS, watchTelemetry } from '../src/client/telemetry.ts'
import { healthMetrics } from '../src/shared/health.ts'
import { SAMPLE_LIFETIME_MS } from '../src/shared/protocol.ts'

const originalFetch = globalThis.fetch
let counts: Record<string, number>

// Exercise the real opt-in batcher while isolating all traffic from the network.
function intercept(respond: (url: string) => Response | Promise<Response>) {
  globalThis.fetch = (async (url, options) => {
    if (url !== '/api/health-metrics') return respond(String(url))
    const batch: Record<string, number> = JSON.parse(String(options?.body))

    for (const [key, count] of Object.entries(batch)) counts[key] = (counts[key] ?? 0) + count

    return new Response(null, { status: 204 })
  }) as typeof fetch
}

beforeEach(() => {
  jest.useFakeTimers()
  counts = {}
  setHealthEnabled(true)
})

afterEach(() => {
  setHealthEnabled(false)
  globalThis.fetch = originalFetch
  jest.useRealTimers()
})

test('health batches discard revoked and failed counts, then flush on time or at either bound', async () => {
  const batches: Record<string, number>[] = []

  globalThis.fetch = (async (_, options) => {
    batches.push(JSON.parse(String(options?.body)))
    if (batches.length === 1) throw new TypeError('Offline')

    return new Response(null, { status: 204 })
  }) as typeof fetch
  countHealth('game_stale')
  await jest.advanceTimersByTimeAsync(10_000)
  setHealthEnabled(false)
  countHealth('stats_failed')
  setHealthEnabled(true)
  countHealth('game_live')
  await jest.advanceTimersByTimeAsync(29_999)
  expect(batches).toHaveLength(0)
  await jest.advanceTimersByTimeAsync(1)
  expect(batches).toEqual([{ game_live: 1 }])
  await jest.advanceTimersByTimeAsync(60_000)
  expect(batches).toHaveLength(1)

  for (let i = 0; i < 999; i++) countHealth('stats_cached')
  expect(batches).toHaveLength(1)
  countHealth('stats_cached')
  expect(batches[1]).toEqual({ stats_cached: 1000 })
  await jest.advanceTimersByTimeAsync(1)

  for (const key of healthMetrics.slice(0, 31)) countHealth(key)
  expect(batches).toHaveLength(2)
  countHealth(healthMetrics[31])
  expect(batches[2]).toEqual(Object.fromEntries(healthMetrics.slice(0, 32).map(key => [key, 1])))
  await jest.advanceTimersByTimeAsync(30_000)
  expect(batches).toHaveLength(3)
})

test('lookup counters distinguish queue delay, duplicate sightings, complete and incomplete results', async () => {
  const lookup = statsLookup(() => {})
  const profiles = [
    [{ airKd: 0, killsPerBattle: 0 }],
    [{ airKd: null, killsPerBattle: 1 }],
    [],
  ]

  intercept(() => Response.json({ modes: profiles.shift() }))
  lookup.add('Player 1')
  lookup.add('First')
  lookup.add('Second')
  lookup.add('Third')
  lookup.add('THIRD')
  await jest.advanceTimersByTimeAsync(7000)
  lookup.add('first')
  lookup.clear()
  await jest.advanceTimersByTimeAsync(30_000)
  expect(counts).toEqual({
    stats_invalid: 1, stats_queued: 3, stats_pending: 1, stats_cached: 1,
    stats_attempt: 3, stats_wait_lt_5s: 2, stats_wait_lt_30s: 1,
    stats_success: 1, stats_partial: 1, stats_zero: 1,
  })
})

test('a cooldown delays new work, and a retry counts as an attempt without another queue wait', async () => {
  const lookup = statsLookup(() => {})
  let first = true

  intercept(() => {
    if (!first) return Response.json({ modes: [] })
    first = false

    return new Response(null, { status: 429 })
  })
  lookup.add('Limited')
  await jest.advanceTimersByTimeAsync(1)
  lookup.add('Limited')
  lookup.add('Other')
  await jest.advanceTimersByTimeAsync(100_000)
  lookup.clear()
  expect(counts).toEqual({
    stats_queued: 2, stats_attempt: 3, stats_retry: 1, stats_wait_lt_5s: 1, stats_wait_gte_30s: 1,
    stats_cooldown: 1, stats_failed: 1, stats_unavailable: 1, stats_zero: 2,
  })
})

test('eviction and clearing distinguish never-started lookups from an in-flight cancellation', async () => {
  const lookup = statsLookup(() => {})

  intercept(() => Response.json({ modes: [] }))

  for (let i = 0; i < 102; i++) lookup.add('Target' + i)
  lookup.clear()
  await jest.advanceTimersByTimeAsync(31_000)
  expect(counts).toEqual({
    stats_queued: 102, stats_attempt: 1, stats_wait_lt_5s: 1, stats_cancelled: 1, stats_dropped: 101,
  })
})

test('squad observations report age bounds and rejection reasons while ignoring deliberate clears', async () => {
  const originalSocket = globalThis.WebSocket
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  let socket: EventTarget
  const received: number[] = []

  // Pass a server frame through the same handler used by the browser.
  function frame(value: unknown) {
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))
  }

  intercept(() => new Response(null, { status: 404 }))
  try {
    globalThis.WebSocket = class extends EventTarget {
      constructor() {
        super()
        socket = this
      }
    } as unknown as typeof WebSocket
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin: 'https://example.test' } })
    connectSquad({
      roomKey: 'e'.repeat(32), name: 'Pilot',
      onStatus: () => {},
      onMessage: (_, age) => received.push(age),
    })
    frame({ type: 'welcome', serverNow: 100_000 })
    frame({ type: 'member', member: { sample: null } })
    frame({ type: 'member', member: { sample: {} } })

    for (const age of [0, 1000, 3000, SAMPLE_LIFETIME_MS, -100, 1.5]) {
      frame({ type: 'sighting', observedAt: 100_000 - age })
    }
    await jest.advanceTimersByTimeAsync(31_000)
    expect(received).toEqual([0, 0, 0, 1000, 3000])
    expect(counts).toEqual({
      squad_missing_time: 1, squad_invalid_time: 2, squad_stale: 1,
      squad_age_lt_1s: 1, squad_age_lt_3s: 1, squad_age_gte_3s: 1,
    })
  } finally {
    globalThis.WebSocket = originalSocket
    if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation)
    else Reflect.deleteProperty(globalThis, 'location')
  }
})

test('malformed game replies count once per incident and keep usable readings from the other endpoint', async () => {
  const statuses: string[] = []
  let poll = 0

  intercept(url => {
    if (url.endsWith('/indicators')) return Response.json({ valid: poll <= 2, compass: 10 })
    poll++
    if (poll <= 2) return Response.json({ invalid: true })
    if (poll === 3) return Response.json({ valid: false })

    return new Response('invalid JSON')
  })
  const stop = watchTelemetry(update => statuses.push(update.status))

  await jest.advanceTimersByTimeAsync(4 * POLL_MS + 1)
  stop()
  await jest.advanceTimersByTimeAsync(31_000)
  expect(statuses).toEqual(['live', 'live', 'waiting', 'unreachable', 'unreachable'])
  expect(counts).toEqual({ game_malformed: 2 })
})
