import type { LookupOutcome } from './analytics.ts'
import { recordOutcome } from './analytics.ts'
import { nickname, publicStats } from "../shared/player-stats.ts";

async function boundedText(stream: ReadableStream<Uint8Array> | null, max: number): Promise<string> {
  if (!stream) throw new SyntaxError('Missing body')
  const reader = stream.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.length
      if (size > max) {
        await reader.cancel()
        throw new SyntaxError('Body exceeds limit')
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
  return new TextDecoder().decode(bytes);
}
const reply = (message: string, status: number) => Response.json({ message }, { status, headers: { "Cache-Control": "no-store" } });
// Keep missing, private and malformed profiles indistinguishable without scheduling a second request.
function unavailable(retryable: boolean): Response {
  return Response.json({ message: 'Public stats unavailable', retryable }, {
    status: 503, headers: { 'Cache-Control': 'no-store' },
  })
}

// Fetch only an exact public nickname after checking the caller and the shared rate limit.
export async function playerStats(request: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "POST") return reply("Method not allowed", 405);
  if (request.headers.get("Origin") !== url.origin) return reply("Origin not allowed", 403);
  let name: string;
  try {
    const body: unknown = JSON.parse(await boundedText(request.body, 512));
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || typeof (body as { nickname?: unknown }).nickname !== "string") return reply("Nickname required", 400);
    name = (body as { nickname: string }).nickname;
    if (nickname(name) !== name) return reply("Invalid nickname", 400);
  } catch { return reply("Invalid request", 400); }
  const started = Date.now()
  let outcome: LookupOutcome = 'limiter_error'
  let signal: AbortSignal | undefined

  try {
    const limit = await env.PLAYER_STATS_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') ?? 'local' })

    if (!limit.success) {
      outcome = 'local_429'

      return reply('Lookup rate limited', 429)
    }
    // Workers accepts "manual", not "error". Reject every redirect below.
    signal = AbortSignal.timeout(5000)
    const response = await fetch(`https://www.thunderskill.com/en/stat/${encodeURIComponent(name)}/export/json`, {
      method: 'GET', redirect: 'manual', signal,
    })

    if (response.status === 429) {
      outcome = 'provider_429'

      return reply('Lookup rate limited', 429)
    }
    if (!response.ok) {
      outcome = response.status === 408 ? 'provider_timeout'
        : response.status >= 500 ? 'provider_5xx' : 'provider_unavailable'

      return unavailable(response.status === 408 || response.status >= 500)
    }
    const parsed = publicStats(JSON.parse(await boundedText(response.body, 256_000)), name)

    if (!parsed) {
      outcome = 'unknown_profile'

      return unavailable(false)
    }
    outcome = parsed.modes.length ? 'success' : 'zero_battles'

    return Response.json(parsed, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    if (signal) {
      outcome = signal.aborted ? 'provider_timeout' : error instanceof SyntaxError ? 'invalid_response' : 'network_error'
    }

    return unavailable(!(error instanceof SyntaxError))
  } finally {
    recordOutcome(env, ctx, started, 'player_stats', outcome)
  }
}
