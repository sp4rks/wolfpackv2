import { killIdentity, record, SAMPLE_LIFETIME_MS } from '../shared/protocol.ts'
import { GAME_ORIGIN, POLL_MS } from "./telemetry.ts";

export type ChatMessage = { id: number; msg: string; sender: string | null; channel: string | null; enemy: boolean; receivedAt: number | null };
export type Sighting = {
  key: string
  player: string
  aircraft: string
  reporter: string | null
  grid: string | null
  altitudeM: number | null
  receivedAt: number
  gridAt?: number
  altitudeAt?: number
}
const MAX_MESSAGES = 200;

export type AltitudeConflict = "aircraft" | "grid" | "reporter" | "age";

// Both fields belong to the same call. Compare the original observation time of each field separately.
const duplicateWindow = 8000

// The stores group by target. Reject conflicting details even inside the duplicate window.
function callConflict(previous: Sighting, next: Sighting): AltitudeConflict | null {
  if (previous.aircraft.trim().toLowerCase() !== next.aircraft.trim().toLowerCase()) return 'aircraft'
  if (previous.grid && next.grid && previous.grid !== next.grid) return 'grid'
  if (previous.reporter && next.reporter) {
    const reporter = killIdentity(previous.reporter)

    if (!reporter || reporter !== killIdentity(next.reporter)) return 'reporter'
  }

  return null
}

// Explain why a carried altitude cannot be preserved, or return null when it can.
export function altitudeConflict(previous: Sighting | undefined, next: Sighting): AltitudeConflict | null {
  if (!previous || next.altitudeM !== null || previous.altitudeM === null) return null
  const altitudeAt = previous.altitudeAt ?? previous.receivedAt

  return callConflict(previous, next) ?? (Math.abs(next.receivedAt - altitudeAt) > duplicateWindow ? 'age' : null)
}

export type AltitudeDropTracker = {
  /** Report whether this previous/next pair was already recorded. */
  seen(previous: Sighting, next: Sighting, reason: AltitudeConflict): boolean;
  /** Forget every recorded pair, e.g. when reports or diagnostics are cleared. */
  clear(): void;
};

// Remember each dropped-altitude pair once, bounded by dropping the oldest entries.
export function altitudeDropTracker(limit = 200): AltitudeDropTracker {
  const keys = new Set<string>();
  return {
    seen(previous, next, reason) {
      const key = `${next.key}|${previous.receivedAt}|${previous.altitudeAt ?? previous.receivedAt}|${next.receivedAt}|${reason}`;
      if (keys.has(key)) return true;
      keys.add(key);
      while (keys.size > limit) keys.delete(keys.keys().next().value!);
      return false;
    },
    clear() { keys.clear(); },
  };
}

// Fill only missing fields, in either arrival order. An incomplete echo must never restart a field's clock.
export function mergeSighting(previous: Sighting | undefined, next: Sighting): Sighting {
  if (!previous || previous.key !== next.key || callConflict(previous, next)) return next
  const gridAt = previous.gridAt ?? previous.receivedAt
  const altitudeAt = previous.altitudeAt ?? previous.receivedAt
  const grid = next.grid === null && previous.grid !== null && Math.abs(next.receivedAt - gridAt) <= duplicateWindow
  const height = next.altitudeM === null && previous.altitudeM !== null &&
    Math.abs(next.receivedAt - altitudeAt) <= duplicateWindow

  if (!grid && !height) return next

  return {
    ...next,
    reporter: next.reporter ?? previous.reporter,
    ...(grid && { grid: previous.grid, gridAt }),
    ...(height && { altitudeM: previous.altitudeM, altitudeAt }),
  }
}

// Reject malformed entries instead of allowing unbounded or non-text game data into the UI.
export function normalizeChat(value: unknown): Omit<ChatMessage, "receivedAt">[] {
  if (!Array.isArray(value)) throw new Error("Invalid chat response");
  const messages = new Map<number, Omit<ChatMessage, "receivedAt">>();
  for (const item of value) {
    const v = record(item);
    if (!v || !Number.isSafeInteger(v.id) || (v.id as number) <= 0 ||
        typeof v.msg !== "string" || !v.msg.trim() || v.msg.length > 4096 ||
        (v.enemy !== undefined && typeof v.enemy !== "boolean")) continue;
    const bounded = (x: unknown) => typeof x === "string" && x.length <= 128 && !/[\x00-\x1f\x7f]/.test(x) && x.trim() ? x.trim() : null;
    const channel = typeof v.mode === "number" && Number.isSafeInteger(v.mode) ? String(v.mode) : bounded(v.mode);
    if (!messages.has(v.id as number)) messages.set(v.id as number, { id: v.id as number, msg: v.msg, sender: bounded(v.sender), channel, enemy: v.enemy === true });
    // Long sessions can return large valid backlogs. Keep only recent IDs,
    // including while normalizing, rather than failing bootstrap forever.
    if (messages.size > MAX_MESSAGES * 2) {
      const ids = [...messages.keys()].sort((a, b) => a - b);
      for (const id of ids.slice(0, ids.length - MAX_MESSAGES)) messages.delete(id);
    }
  }
  return [...messages.values()].sort((a, b) => a.id - b.id).slice(-MAX_MESSAGES);
}

const calloutVerbs = ["I'm attacking", "Assaulting", "Starting combat with", "Engaging with", "Attack", "Destroy", "Eliminate", "Someone, attack"] as const;
const prefix = new RegExp(`^(?:${calloutVerbs.join("|")}) (.+)!$`);
// Game color decoration is presentation only. Other markup stays literal text.
export function stripGameColors(value: string): string {
  return value.replace(/<color(?:=[^<>\r\n]{1,100})?>|<\/color>/gi, "");
}
// Recognize probable callouts worth diagnosing even when strict parsing fails.
export function isCalloutMessage(value: string): boolean {
  const stripped = stripGameColors(value).trim();
  return calloutVerbs.some(verb => stripped === verb || stripped.startsWith(`${verb} `)) || /\balt\./i.test(stripped);
}
export function parseSighting(message: ChatMessage): Sighting | null {
  if (message.enemy || message.receivedAt === null) return null;
  // Only game color wrappers are removed; all other markup remains plain text.
  let value = stripGameColors(message.msg).trim();
  let grid: string | null = null, altitudeM: number | null = null;
  const suffix = value.match(/\s*\[([^\[\]]*)\]\s*$/);
  if (suffix) {
    value = value.slice(0, suffix.index).trim();
    const parts = suffix[1]!.split(/,\s*(?=alt\.)/i);
    if (/^[A-Za-z]{1,2}\d{1,3}$/.test(parts[0]!.trim())) grid = parts[0]!.trim().toUpperCase();
    if (parts.length === 2) {
      const a = parts[1]!.match(/^alt\.\s*([+-]?(?:\d{1,3}(?:[ ,]\d{3})+|\d+)(?:\.\d+)?)\s*(m|ft)$/i);
      if (a) {
        const n = Number(a[1]!.replace(/[ ,]/g, "")) * (a[2]!.toLowerCase() === "ft" ? 0.3048 : 1);
        if (Number.isFinite(n) && Math.abs(n) <= 100_000) altitudeM = n;
      }
    }
  }
  const target = value.match(prefix)?.[1];
  if (!target?.endsWith(")")) return null;
  let depth = 0, open = -1;
  for (let i = target.length - 1; i >= 0; i--) {
    if (target[i] === ")") depth++;
    else if (target[i] === "(" && --depth === 0) { open = i; break; }
  }
  if (open < 1) return null;
  const player = target.slice(0, open).trim(), aircraft = target.slice(open + 1, -1).trim();
  if (!player || player.toLowerCase() === "my target" || !aircraft || player.length > 128 || aircraft.length > 128 || /[<>]/.test(player + aircraft)) return null;
  const reporter = message.sender ? stripGameColors(message.sender).trim() || null : null;
  return { key: player.toLocaleLowerCase(), player, aircraft, reporter, grid, altitudeM, receivedAt: message.receivedAt };
}

export type ChatUpdate = { status: "live" | "retrying"; messages: ChatMessage[]; fresh: ChatMessage[]; reset: boolean; relayFresh: boolean };

type ChatRead = { wall: number; tick: number; session: number | undefined }

// A long pause invalidates the game's undated backlog even when no HTTP request failed.
// Wall time covers system sleep on platforms where the monotonic clock also pauses.
function chatGap({ wall, tick }: ChatRead): boolean {
  const elapsed = Date.now() - wall

  return elapsed < 0 || Math.max(elapsed, performance.now() - tick) >= SAMPLE_LIFETIME_MS
}

// Keep at most one request in flight. Only relay an interval bracketed by reads in the same joined session.
export function watchChat(joinedSession: () => number | undefined, onUpdate: (update: ChatUpdate) => void) {
  const stop = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let first = true
  let previous: ChatRead | undefined
  let joinPending = false
  let cursor = 0
  let messages: ChatMessage[] = []

  document.addEventListener('freeze', () => { previous = undefined }, { signal: stop.signal })

  // A recovery snapshot can contain old messages or a new ID sequence. Advance the cursor without dating either.
  async function poll() {
    const prior = previous && !chatGap(previous) ? previous : undefined
    const current = { wall: Date.now(), tick: performance.now(), session: joinedSession() }
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(first ? 30_000 : 3_000)])
    const options: RequestInit & { targetAddressSpace: 'loopback' } = {
      signal, targetAddressSpace: 'loopback', mode: 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error',
    }

    timer = undefined
    first = false
    previous = current
    try {
      const response = await fetch(`${GAME_ORIGIN}/gamechat?lastId=${prior ? cursor : 0}`, options)

      if (!response.ok) throw new Error('Chat unavailable')
      const incoming = normalizeChat(await response.json())

      if (stop.signal.aborted) return
      // A freeze can interrupt an in-flight read, including the initial browser permission prompt.
      if (previous !== current || chatGap(prior ?? current)) throw new Error('Chat interrupted')

      const max = incoming.at(-1)?.id ?? 0
      const reset = !prior && max < cursor
      const receivedAt = prior ? Date.now() : null
      const fresh: ChatMessage[] = []
      const relayFresh = current.session !== undefined && current.session === prior?.session &&
        current.session === joinedSession()

      if (reset) {
        messages = []
        cursor = 0
      }

      for (const entry of incoming) {
        if (entry.id <= cursor) continue
        const msg = { ...entry, receivedAt }

        messages.push(msg)
        if (msg.receivedAt !== null) fresh.push(msg)
      }
      cursor = Math.max(cursor, max)
      messages = messages.slice(-MAX_MESSAGES)
      onUpdate({ status: 'live', messages: [...messages].reverse(), fresh, reset, relayFresh })
    } catch {
      if (stop.signal.aborted) return
      previous = undefined
      onUpdate({ status: 'retrying', messages: [...messages].reverse(), fresh: [], reset: false, relayFresh: false })
    }
    if (!stop.signal.aborted) timer = setTimeout(poll, joinPending ? 0 : POLL_MS)
    joinPending = false
  }

  void poll()

  return {
    // Read the ambiguous interval immediately on welcome, once any pending request has finished.
    joined() {
      if (timer === undefined) joinPending = true
      else {
        clearTimeout(timer)
        void poll()
      }
    },
    // Discard callbacks and lifecycle events from the previous map or game connection.
    stop() {
      stop.abort()
      clearTimeout(timer)
    },
  }
}
