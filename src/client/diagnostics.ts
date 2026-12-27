import { createRoomKey } from "../shared/protocol.ts";
import type { RoomSighting } from "../shared/protocol.ts";

export type ReportPick = { aircraft: string; grid: string | null; reporter: string | null; receivedAt: number; altitudeM: number | null };
export type DiagnosticEventInput =
  | { type: "callout"; msg: string; sender: string | null; channel: string | null; enemy: boolean; parsed: RoomSighting | null; relayed: boolean; reason?: string }
  | { type: "room-sighting"; player: string; aircraft: string; grid: string | null; altitudeM: number | null; reporter: string | null }
  | { type: "altitude-dropped"; reason: string; previous: ReportPick; next: ReportPick }
  | { type: "status"; chat?: string; squad?: string; combat?: boolean; clear?: string };
type DiagnosticEvent = DiagnosticEventInput & { at: number };

// Make invisible characters visible as literal text escapes, preserving odd separators for log inspection.
export function escapeInvisible(value: string): string {
  return value.replace(/[\p{C}\p{Zs}]/gu, char => char === " " ? char : `\\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`);
}

// Escape, then clip to the endpoint limit without leaving a dangling high surrogate for the worker to reject.
function boundedInvisible(value: string, max: number): string {
  const escaped = escapeInvisible(value).slice(0, max);
  const last = escaped.charCodeAt(escaped.length - 1);
  return last >= 0xD800 && last <= 0xDBFF ? escaped.slice(0, -1) : escaped;
}

// Escape raw game-text fields (including parsed names) and then truncate them to the endpoint limits; format-validated and display fields are left alone.
function escapedEvent(event: DiagnosticEventInput): DiagnosticEventInput {
  if (event.type === "callout") return {
    ...event,
    msg: boundedInvisible(event.msg, 512),
    sender: event.sender === null ? null : boundedInvisible(event.sender, 128),
    channel: event.channel === null ? null : boundedInvisible(event.channel, 128),
    parsed: event.parsed === null ? null : {
      ...event.parsed,
      player: boundedInvisible(event.parsed.player, 128),
      aircraft: boundedInvisible(event.parsed.aircraft, 128),
      reporter: event.parsed.reporter === null ? null : boundedInvisible(event.parsed.reporter, 128),
    },
  };
  if (event.type === "room-sighting") return { ...event, player: boundedInvisible(event.player, 128), aircraft: boundedInvisible(event.aircraft, 128), reporter: event.reporter === null ? null : boundedInvisible(event.reporter, 128) };
  if (event.type === "altitude-dropped") return {
    ...event,
    previous: { ...event.previous, aircraft: boundedInvisible(event.previous.aircraft, 128), reporter: event.previous.reporter === null ? null : boundedInvisible(event.previous.reporter, 128) },
    next: { ...event.next, aircraft: boundedInvisible(event.next.aircraft, 128), reporter: event.next.reporter === null ? null : boundedInvisible(event.next.reporter, 128) },
  };
  return event;
}

// Correlate batches from one page load without sending any room secret.
function sessionId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const hex = createRoomKey();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Buffer opt-in diagnostics in memory and send each batch once, dropping failures.
export function sightingDiagnostics() {
  const session = sessionId(), buffer: DiagnosticEvent[] = [];
  let active: AbortController | undefined
  let enabled = false, busy = false, player = "You", roomForHash: string | null = null, roomHash: string | null = null, generation = 0;
  async function flush(): Promise<void> {
    if (busy || !enabled || !buffer.length) return;
    busy = true;
    try {
      while (enabled && buffer.length) {
        const events: DiagnosticEvent[] = []; let bytes = 96;
        while (buffer.length) {
          const event = buffer[0]!, size = new TextEncoder().encode(JSON.stringify(event)).length;
          if (events.length && bytes + size > 24_000) break;
          events.push(buffer.shift()!); bytes += size;
        }
        try {
          active = new AbortController()
          await fetch('/api/diagnostics', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ session, room: roomHash, player, events }),
            signal: AbortSignal.any([active.signal, AbortSignal.timeout(8000)]),
          })
        } catch { /* Deliberately drop failed batches instead of retrying. */ }
        finally { active = undefined }
      }
    } finally { busy = false; }
  }
  setInterval(() => { void flush(); }, 5000);
  return {
    // An opt-out also cancels a batch already in flight.
    setEnabled(value: boolean) {
      enabled = value
      if (!value) {
        buffer.length = 0
        active?.abort()
      }
    },
    setPlayer(value: string) { player = value; },
    setRoom(key: string | null) {
      if (key === roomForHash) return;
      roomForHash = key; const token = ++generation;
      if (!key || !crypto.subtle) { roomHash = null; return; }
      void crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))
        .then(digest => { if (token === generation) roomHash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 16); })
        .catch(() => { if (token === generation) roomHash = null; });
    },
    record(event: DiagnosticEventInput) {
      if (!enabled) return;
      buffer.push({ ...escapedEvent(event), at: Date.now() });
      while (buffer.length > 100) buffer.shift();
    },
  };
}
