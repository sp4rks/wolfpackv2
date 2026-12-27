import type { HealthMetric } from '../shared/health.ts'
import { healthMetrics } from '../shared/health.ts'

const counts = new Map<HealthMetric, number>()
let enabled = false
let active: AbortController | undefined
let timer: ReturnType<typeof setTimeout> | undefined

// Send each batch once. A slow or failed request must never block the game or build up a backlog.
async function flush(): Promise<void> {
  clearTimeout(timer)
  timer = undefined
  if (active || !enabled || !counts.size) return
  const controller = new AbortController()
  const body = JSON.stringify(Object.fromEntries(counts))

  counts.clear()
  active = controller
  try {
    await fetch('/api/health-metrics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      body,
    })
  } catch { /* Discard failed and cancelled batches. */ }
  finally {
    if (active === controller) active = undefined
  }
}

// Forget buffered counts immediately on revocation, including storage failures and changes in other tabs.
export function setHealthEnabled(value: boolean): void {
  enabled = value
  if (value) return
  counts.clear()
  clearTimeout(timer)
  timer = undefined
  active?.abort()
  active = undefined
}

// The allowlist is the entire payload vocabulary. Never accept a name, identifier, message or raw measurement.
export function countHealth(key: HealthMetric): void {
  if (!enabled || !healthMetrics.includes(key)) return
  if (counts.size >= 32 && !counts.has(key)) return
  const count = Math.min(1000, (counts.get(key) ?? 0) + 1)

  counts.set(key, count)
  timer ??= setTimeout(flush, 30_000)
  if (!active && (counts.size === 32 || count === 1000)) void flush()
}
