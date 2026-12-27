import { addFailures } from './failures.ts'
import { boundedText } from './bounded-text.ts'
import { healthMetrics } from '../shared/health.ts'
import { record } from '../shared/protocol.ts'

const allowed = new Set<string>(healthMetrics)
const maxBytes = 4096

// Never echo client input, even on failure.
function reply(status: number) {
  return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })
}

// Validate the whole batch before writing any counters. Only the limiter sees the connecting IP.
export async function healthReport(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'POST') return reply(405)
  if (request.headers.get('Origin') !== url.origin) return reply(403)
  const mediaType = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()

  if (mediaType !== 'application/json' || Number(request.headers.get('Content-Length')) > maxBytes) return reply(400)
  let batch: Record<string, unknown> | null

  try {
    batch = record(JSON.parse(await boundedText(request.body, maxBytes)))
  } catch {
    return reply(400)
  }
  if (!batch) return reply(400)
  const entries = Object.entries(batch)
  const counters: [string, number][] = []

  if (!entries.length || entries.length > 32) return reply(400)

  for (const [key, count] of entries) {
    if (!allowed.has(key) || typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 1000) {
      return reply(400)
    }
    counters.push([key, count])
  }

  try {
    const limit = await env.HEALTH_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') ?? 'local' })

    if (!limit.success) return reply(429)

    let failed = false

    for (const [key, count] of counters) {
      try {
        env.ANALYTICS.writeDataPoint({ indexes: [key], blobs: [key, env.VERSION.id], doubles: [count] })
      } catch {
        // A dropped sample must not prevent the remaining samples or the independent D1 totals.
        failed = true
      }
    }
    await addFailures(env, counters)

    return reply(failed ? 503 : 204)
  } catch {
    return reply(503)
  }
}
