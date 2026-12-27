import type { HealthMetric } from '../shared/health.ts'

// Keep this list independent of the broader set of sampled client counters.
const clientFailures = [
  'stats_invalid', 'stats_failed', 'stats_cooldown', 'stats_dropped', 'stats_partial',
  'game_malformed', 'game_denied', 'game_unreachable', 'game_stale', 'game_aircraft_missing',
  'game_map_unknown', 'game_map_error', 'game_map_offline', 'game_map_stale',
  'squad_missing_time', 'squad_stale', 'squad_invalid_time', 'squad_missing_sample', 'squad_join_failed',
  'squad_disconnected',
] satisfies HealthMetric[]

const categories = new Set<string>([
  ...clientFailures,
  'player_stats_local_429', 'player_stats_provider_429', 'player_stats_limiter_error', 'player_stats_provider_timeout',
  'player_stats_provider_5xx', 'player_stats_provider_unavailable', 'player_stats_network_error',
  'player_stats_invalid_response', 'player_stats_unknown_profile', 'squad_upgrade_room_full', 'squad_upgrade_upgrade_error',
])

const increment = `INSERT INTO failures (hour_utc, version, category, count) VALUES (?, ?, ?, ?)
  ON CONFLICT (hour_utc, version, category) DO UPDATE SET count = count + excluded.count`

// Store Unix seconds at the start of the UTC hour. Never retain the individual event time.
function hourUtc(ms: number) {
  return Math.floor(ms / 3_600_000) * 3600
}

// D1 batches run in a transaction. Add the counts themselves so batching does not distort the totals.
export async function addFailures(env: Env, counters: [string, number][]) {
  const hour = hourUtc(Date.now())
  const writes = counters.filter(([key]) => categories.has(key)).map(([key, count]) =>
    env.FAILURES.prepare(increment).bind(hour, env.VERSION.id, key, count),
  )

  if (writes.length) await env.FAILURES.batch(writes)
}

// The schedule expires whole buckets even when nobody is playing.
export async function purgeFailures(env: Env, scheduledTime: number) {
  const cutoff = hourUtc(scheduledTime) - 14 * 86400

  await env.FAILURES.prepare('DELETE FROM failures WHERE hour_utc <= ?').bind(cutoff).run()
}
