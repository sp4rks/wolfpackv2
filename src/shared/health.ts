// The browser and Worker share a closed set of counters. Keep identifying values out of these labels.
export const healthMetrics = [
  'stats_invalid', 'stats_queued', 'stats_cached', 'stats_pending', 'stats_unavailable', 'stats_attempt',
  'stats_retry', 'stats_wait_lt_5s', 'stats_wait_lt_30s', 'stats_wait_gte_30s', 'stats_cooldown', 'stats_failed',
  'stats_cancelled', 'stats_zero', 'stats_partial', 'stats_success', 'stats_dropped', 'stats_disabled', 'stats_squad_only',
  'game_malformed', 'game_live', 'game_waiting', 'game_denied', 'game_unreachable', 'game_stale',
  'game_recovered_lt_10s', 'game_recovered_lt_60s', 'game_recovered_gte_60s', 'game_aircraft_missing',
  'game_map_unknown', 'game_map_error', 'game_map_ready', 'game_map_offline', 'game_map_stale',
  'squad_missing_time', 'squad_stale', 'squad_invalid_time', 'squad_age_lt_1s', 'squad_age_lt_3s', 'squad_age_gte_3s',
  'squad_missing_sample', 'squad_join', 'squad_rejoin', 'squad_auto_retry', 'squad_joined', 'squad_join_failed',
  'squad_disconnected', 'squad_left',
] as const

export type HealthMetric = typeof healthMetrics[number]
