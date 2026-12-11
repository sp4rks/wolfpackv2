import { displayName, record } from "../shared/protocol.ts";

export type DiagnosticsBatch = { session: string; room: string | null; player: string; events: Array<Record<string, unknown>> };
type ParsedSighting = { player: string; aircraft: string; grid: string | null; altitudeM: number | null; reporter: string | null };
type DroppedReport = { aircraft: string; grid: string | null; reporter: string | null; receivedAt: number; altitudeM: number | null };
const MAX_BODY = 32_768;
const calloutReasons = new Set(["not-parsed", "not-relay-fresh", "no-squad", "not-joined", "no-combat", "squad-not-sent"]);
const altitudeReasons = new Set(["aircraft", "grid", "reporter", "age"]);
const chatStatuses = new Set(["connecting", "live", "retrying", "disconnected"]);
const squadStatuses = new Set(["connecting", "joined", "disconnected"]);
const clears = new Set(["map-reset", "local-reset"]);

// Return a bounded string without control characters, or undefined when invalid.
function text(value: unknown, max = 128): string | undefined {
  return typeof value === "string" && value.length <= max && !/\p{C}/u.test(value) ? value : undefined;
}

// Return a required non-blank bounded string, or undefined when invalid.
function requiredText(value: unknown, max = 128): string | undefined {
  const result = text(value, max);
  return result?.trim() ? result : undefined;
}

// Return a nullable bounded string, using undefined for invalid values.
function nullableText(value: unknown, max = 128): string | null | undefined {
  return value === null ? null : text(value, max);
}

// Return a nullable bounded altitude, using undefined for invalid values.
function nullableAltitude(value: unknown): number | null | undefined {
  return value === null ? null : typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 100_000 ? value : undefined;
}

// Keep only the parsed sighting fields, dropping every unknown field.
function parsedSighting(value: unknown): ParsedSighting | undefined {
  const sighting = record(value);
  if (!sighting) return undefined;
  const player = requiredText(sighting.player), aircraft = requiredText(sighting.aircraft);
  const grid = nullableText(sighting.grid), reporter = nullableText(sighting.reporter), altitudeM = nullableAltitude(sighting.altitudeM);
  if (!player || !aircraft || grid === undefined || reporter === undefined || altitudeM === undefined) return undefined;
  return { player, aircraft, grid, altitudeM, reporter };
}

// Keep only the report fields needed to explain a dropped altitude.
function droppedReport(value: unknown): DroppedReport | undefined {
  const report = record(value);
  if (!report) return undefined;
  const aircraft = requiredText(report.aircraft), grid = nullableText(report.grid), reporter = nullableText(report.reporter);
  const receivedAt = report.receivedAt, altitudeM = nullableAltitude(report.altitudeM);
  if (!aircraft || grid === undefined || reporter === undefined || altitudeM === undefined ||
      typeof receivedAt !== "number" || !Number.isSafeInteger(receivedAt) || receivedAt < 0) return undefined;
  return { aircraft, grid, reporter, receivedAt, altitudeM };
}

// Validate one event and rebuild it from allowlisted fields only.
function diagnosticEvent(value: unknown): Record<string, unknown> | null {
  const event = record(value);
  if (!event || typeof event.at !== "number" || !Number.isSafeInteger(event.at) || event.at < 0) return null;
  const base = { type: event.type as string, at: event.at };
  if (event.type === "callout") {
    const msg = requiredText(event.msg, 512), sender = nullableText(event.sender), channel = nullableText(event.channel);
    const parsed = event.parsed === null ? null : parsedSighting(event.parsed);
    if (!msg || sender === undefined || channel === undefined || parsed === undefined ||
        typeof event.enemy !== "boolean" || typeof event.relayed !== "boolean") return null;
    let reason: string | undefined;
    if (event.reason !== undefined) {
      reason = text(event.reason);
      if (!reason || !calloutReasons.has(reason)) return null;
    }
    if (!event.relayed && !reason) return null;
    return { ...base, msg, sender, channel, enemy: event.enemy, parsed, relayed: event.relayed, ...(reason && !event.relayed ? { reason } : {}) };
  }
  if (event.type === "room-sighting") {
    const sighting = parsedSighting(event);
    return sighting ? { ...base, ...sighting } : null;
  }
  if (event.type === "altitude-dropped") {
    const reason = text(event.reason), previous = droppedReport(event.previous), next = droppedReport(event.next);
    if (!reason || !altitudeReasons.has(reason) || !previous || !next) return null;
    return { ...base, reason, previous, next };
  }
  if (event.type === "status") {
    const status: Record<string, unknown> = { ...base };
    if (event.chat !== undefined) {
      const chat = text(event.chat);
      if (!chat || !chatStatuses.has(chat)) return null;
      status.chat = chat;
    }
    if (event.squad !== undefined) {
      const squad = text(event.squad);
      if (!squad || !squadStatuses.has(squad)) return null;
      status.squad = squad;
    }
    if (event.combat !== undefined) {
      if (typeof event.combat !== "boolean") return null;
      status.combat = event.combat;
    }
    if (event.clear !== undefined) {
      const clear = text(event.clear);
      if (!clear || !clears.has(clear)) return null;
      status.clear = clear;
    }
    return [status.chat, status.squad, status.combat, status.clear].some(value => value !== undefined) ? status : null;
  }
  return null;
}

// Validate a diagnostics batch without trusting any caller-supplied fields.
export function diagnosticsBatch(value: unknown): DiagnosticsBatch | null {
  const batch = record(value);
  if (!batch || typeof batch.session !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(batch.session) ||
      (batch.room !== null && (typeof batch.room !== "string" || !/^[0-9a-f]{16}$/.test(batch.room)))) return null;
  const player = displayName(batch.player);
  if (!player || !Array.isArray(batch.events) || batch.events.length === 0 || batch.events.length > 100) return null;
  const events: Array<Record<string, unknown>> = [];
  for (const event of batch.events) {
    const valid = diagnosticEvent(event);
    if (!valid) return null;
    events.push(valid);
  }
  return { session: batch.session, room: batch.room as string | null, player, events };
}

// Read a request body while enforcing the byte limit on the actual stream.
async function boundedText(stream: ReadableStream<Uint8Array> | null, max: number): Promise<string> {
  if (!stream) throw new Error("Missing body");
  const reader = stream.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.length; if (size > max) { await reader.cancel(); throw new Error("Too large"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
  return new TextDecoder().decode(bytes);
}
const reply = (message: string, status: number) => Response.json({ message }, { status, headers: { "Cache-Control": "no-store" } });

// Accept one validated batch, log each event for Workers Logs, and never log request metadata.
export async function diagnostics(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "POST") return reply("Method not allowed", 405);
  if (request.headers.get("Origin") !== url.origin) return reply("Origin not allowed", 403);
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) return reply("Invalid request", 400);
  const length = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(length) && length > MAX_BODY) return reply("Invalid request", 400);
  let batch: DiagnosticsBatch | null;
  try {
    batch = diagnosticsBatch(JSON.parse(await boundedText(request.body, MAX_BODY)));
  } catch { return reply("Invalid request", 400); }
  if (!batch) return reply("Invalid request", 400);
  const limit = await env.DIAGNOSTICS_LIMIT.limit({ key: request.headers.get("CF-Connecting-IP") ?? "local" });
  if (!limit.success) return reply("Diagnostics rate limited", 429);
  for (const event of batch.events) console.log(JSON.stringify({ diagnostic: "sighting", session: batch.session, room: batch.room, player: batch.player, ...event }));
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
