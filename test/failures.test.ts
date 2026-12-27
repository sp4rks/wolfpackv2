import { expect, mock, test } from 'bun:test'

import { Miniflare } from 'miniflare'

import { createRoomKey, SOCKET_PROTOCOL } from '../src/shared/protocol.ts'

// Exercise the public Worker handlers with a local D1 database and no upstream network calls.
test('hourly failure totals add counts atomically, isolate both sinks and expire without traffic', async () => {
  mock.module('cloudflare:workers', () => ({ DurableObject: class {} }))
  const { default: worker } = await import('../src/worker/index.ts')
  const fixture = new Miniflare({
    workers: [{
      config: {
        name: 'failure-test', compatibilityDate: '2026-11-23',
        manifest: {
          mainModule: 'index.js', modulesRoot: '/',
          modules: { 'index.js': { type: 'esm', contents: 'export default {}' } },
        },
        env: { FAILURES: { type: 'd1', id: 'fixture-only' } },
      },
    }],
  })

  try {
    const db = await fixture.getD1Database('FAILURES')
    const schema = await Bun.file('scripts/failures.sql').text()

    await db.prepare(schema).run()
    const origin = 'https://example.test'
    const headers = { Origin: origin, 'Content-Type': 'application/json' }
    const writes: Promise<unknown>[] = []
    const ctx = { waitUntil: (task: Promise<unknown>) => writes.push(task) }
    const sample = mock(() => {})
    const env = {
      VERSION: { id: 'v1' }, FAILURES: db, ANALYTICS: { writeDataPoint: sample },
      HEALTH_LIMIT: { limit: async () => ({ success: true }) },
      PLAYER_STATS_LIMIT: { limit: async () => ({ success: false }) },
      SQUADS: { getByName: () => ({ fetch: async () => new Response(null, { status: 503 }) }) },
    }

    // Only the server supplies the release and time bucket.
    const post = (body: unknown, path = 'health-metrics') => worker.fetch(new Request(origin + '/api/' + path, {
      method: 'POST', headers, body: JSON.stringify(body),
    }), env, ctx)

    // Use a fresh handshake for each attempt.
    const upgrade = () => worker.fetch(new Request(origin + '/api/squad', {
      headers: { ...headers, Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `${SOCKET_PROTOCOL}, room.${createRoomKey()}` },
    }), env, ctx)

    // Pin the hour for deterministic tests, including when this runs during an hour rollover.
    const hour = Date.UTC(2026, 3, 1, 16) / 1000
    const now = Date.now

    Date.now = () => hour * 1000 + 123456
    try {
      expect((await post({ stats_failed: 3, nickname: 'Private' })).status).toBe(400)
      const results = await Promise.all([2, 3, 7].map(stats_failed => post({ stats_failed, stats_success: 8 })))

      expect(results.map(response => response.status)).toEqual([204, 204, 204])
      expect((await post({ game_stale: 5, squad_disconnected: 9, squad_joined: 2 })).status).toBe(204)
      expect((await post({ nickname: 'TestPilot' }, 'player-stats')).status).toBe(429)
      expect((await upgrade()).status).toBe(503)
      expect(writes).toHaveLength(2)
      await Promise.all(writes)
      env.VERSION.id = 'v2'
      sample.mockImplementation(() => { throw new Error('sample failed') })
      expect((await post({ stats_failed: 4 })).status).toBe(503)
      expect((await post({ nickname: 'TestPilot' }, 'player-stats')).status).toBe(429)
      await Promise.all(writes)
      Date.now = () => (hour + 3600) * 1000
      sample.mockImplementation(() => {})
      expect((await post({ stats_failed: 10 })).status).toBe(204)
    } finally {
      Date.now = now
    }
    const query = db.prepare('SELECT * FROM failures ORDER BY hour_utc, version, category')

    expect((await query.all()).results).toEqual([
      { hour_utc: hour, version: 'v1', category: 'game_stale', count: 5 },
      { hour_utc: hour, version: 'v1', category: 'player_stats_local_429', count: 1 },
      { hour_utc: hour, version: 'v1', category: 'squad_disconnected', count: 9 },
      { hour_utc: hour, version: 'v1', category: 'squad_upgrade_room_full', count: 1 },
      { hour_utc: hour, version: 'v1', category: 'stats_failed', count: 12 },
      { hour_utc: hour, version: 'v2', category: 'player_stats_local_429', count: 1 },
      { hour_utc: hour, version: 'v2', category: 'stats_failed', count: 4 },
      { hour_utc: hour + 3600, version: 'v2', category: 'stats_failed', count: 10 },
    ])
    await worker.scheduled({ scheduledTime: (hour + 14 * 86400) * 1000 }, env)
    expect((await query.all()).results).toEqual([
      { hour_utc: hour + 3600, version: 'v2', category: 'stats_failed', count: 10 },
    ])

    // A real D1 failure must not block Analytics Engine or change the outcome of a lookup or upgrade.
    await db.exec('DROP TABLE failures')
    sample.mockClear()
    expect((await post({ stats_failed: 4 })).status).toBe(503)
    expect((await post({ nickname: 'TestPilot' }, 'player-stats')).status).toBe(429)
    expect((await upgrade()).status).toBe(503)
    await Promise.all(writes)
    expect(sample).toHaveBeenCalledTimes(3)
  } finally {
    await fixture.dispose()
  }
})
