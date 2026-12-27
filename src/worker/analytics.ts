import { addFailures } from './failures.ts'

export type LookupOutcome =
  | 'success' | 'zero_battles' | 'local_429' | 'provider_429' | 'limiter_error'
  | 'provider_timeout' | 'provider_5xx' | 'provider_unavailable' | 'network_error'
  | 'invalid_response' | 'unknown_profile'

type Measurement =
  | [operation: 'player_stats', outcome: LookupOutcome]
  | [operation: 'squad_upgrade', outcome: 'upgraded' | 'room_full' | 'upgrade_error']

// Only fixed categories and the Worker release belong in this dataset. Never attach a request or error.
export function recordOutcome(env: Env, ctx: ExecutionContext, started: number, ...[operation, outcome]: Measurement) {
  const category = `${operation}_${outcome}`

  if (outcome !== 'success' && outcome !== 'zero_battles' && outcome !== 'upgraded') {
    try {
      ctx.waitUntil(addFailures(env, [[category, 1]]).catch(() => {}))
    } catch {
      // Even a rejected background task must leave the original response and the sampled measurement intact.
    }
  }
  try {
    const ms = Date.now() - started
    const latency = ms < 250 ? 'lt_250ms' : ms < 1000 ? 'lt_1s' : ms < 3000 ? 'lt_3s' : 'gte_3s'

    env.ANALYTICS.writeDataPoint({ indexes: [category], blobs: [outcome, env.VERSION.id, latency] })
  } catch {
    // Analytics Engine queues writes synchronously. Drop a failed measurement without disrupting play.
  }
}
