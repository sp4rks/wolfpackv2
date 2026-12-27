import type { ClientMessage, RoomSighting, ServerMessage, Telemetry } from '../shared/protocol.ts'
import {
  createRoomKey, displayName, isRoomKey, roomSighting, SAMPLE_LIFETIME_MS, SOCKET_PATH, SOCKET_PROTOCOL,
} from '../shared/protocol.ts'
import { countHealth } from './health.ts'

export type SquadStatus = "connecting" | "joined" | "disconnected";

// Only an absent invite (undefined) permits fallback to a saved room. A malformed invite returns null.
export function inviteKey(url = new URL(location.href)): string | null | undefined {
  const keys = new URLSearchParams(url.hash.slice(1)).getAll('room')

  if (!keys.length) return undefined

  return keys.length === 1 && isRoomKey(keys[0]) ? keys[0] : null
}

export function inviteUrl(roomKey: string, origin = location.origin): URL {
  if (!isRoomKey(roomKey)) throw new Error("Invalid squad invite");
  const url = new URL("/", origin);
  url.hash = `room=${roomKey}`;
  return url;
}

// Keep a private identity across retries and manual rejoins in this tab only.
let session: { roomKey: string; reconnectToken: string } | undefined

export function connectSquad(options: {
  roomKey: string;
  name: string;
  /** Include the socket close code on disconnect so the dashboard can distinguish transient failures. */
  onStatus: (status: SquadStatus, closeCode?: number) => void

  /** Include the upper bound on the age of accepted flight readings and radio observations. */
  onMessage: (message: ServerMessage, ageMs: number) => void
}) {
  const name = displayName(options.name);
  if (!name || !isRoomKey(options.roomKey)) throw new Error("Invalid squad invite or name");

  if (session?.roomKey !== options.roomKey) {
    session = { roomKey: options.roomKey, reconnectToken: createRoomKey() }
  }
  const { reconnectToken } = session
  const url = new URL(SOCKET_PATH, location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, [SOCKET_PROTOCOL, `room.${options.roomKey}`]);
  let joined = false;
  let combat = false;
  options.onStatus("connecting");

  function send(message: ClientMessage): boolean {
    if (socket.readyState !== WebSocket.OPEN) return false;
    // A congested connection cannot guarantee delivery of a clear. Disconnect
    // instead, so the room removes this member and their last sample.
    if (socket.bufferedAmount >= 8192) { socket.close(1000, "Connection congested"); return false; }
    socket.send(JSON.stringify(message));
    return true;
  }

  // The room issued its timestamp between our join and welcome. Use the earlier bound to send
  // observations and the later one to receive them, so delay on either leg counts against freshness.
  let joinAt = performance.now()
  let joinWall = Date.now()
  let welcomeAt = 0
  let serverNow: number | undefined

  // After a long sleep or wall clock adjustment the bounds can become too wide for any fresh
  // frame to pass. Ask for a new handshake instead of leaving an apparently live, silent connection.
  function clockExpired(): boolean {
    const drift = (Date.now() - joinWall) - (performance.now() - joinAt)

    if (Math.abs(drift) < SAMPLE_LIFETIME_MS) return false
    socket.close(4000, 'Squad clock changed')

    return true
  }

  // Use elapsed time only. Pilots' system clocks need not agree with one another or with the room.
  function observation(ageMs: number): number | undefined {
    if (serverNow === undefined) return undefined

    return Math.floor(serverNow + (performance.now() - welcomeAt) - ageMs)
  }

  socket.addEventListener('open', () => {
    joinAt = performance.now()
    joinWall = Date.now()
    send({ type: 'join', name, reconnectToken })
  })
  socket.addEventListener('message', (event: MessageEvent<string>) => {
    const message = JSON.parse(event.data) as ServerMessage
    const elapsed = Math.max(performance.now() - joinAt, Date.now() - joinWall)
    let ageMs = 0

    if (message.type === 'welcome') {
      if (elapsed >= SAMPLE_LIFETIME_MS) {
        socket.close(4000, 'Squad handshake expired')

        return
      }
      welcomeAt = performance.now()
      serverNow = Number.isSafeInteger(message.serverNow) ? message.serverNow : undefined
      joined = true
      combat = Object.hasOwn(message, 'kills')
      options.onStatus('joined')
    } else if (message.type === 'sighting' || (message.type === 'member' && message.member.sample)) {
      // Untimed legacy frames cannot establish freshness. Clears and membership updates still work.
      const at = message.observedAt

      if (serverNow === undefined || at === undefined) {
        countHealth('squad_missing_time')

        return
      }
      if (!Number.isSafeInteger(at) || clockExpired()) {
        countHealth('squad_invalid_time')

        return
      }
      ageMs = Math.ceil(serverNow + elapsed - at)
      if (ageMs < 0 || ageMs >= SAMPLE_LIFETIME_MS) {
        countHealth(ageMs < 0 ? 'squad_invalid_time' : 'squad_stale')

        return
      }
      // Includes the age at send time and the handshake uncertainty, not just network transit.
      countHealth(ageMs < 1000 ? 'squad_age_lt_1s' : ageMs < 3000 ? 'squad_age_lt_3s' : 'squad_age_gte_3s')
    }
    options.onMessage(message, ageMs)
  })
  socket.addEventListener('close', event => {
    joined = false;
    options.onStatus('disconnected', event.code)
  });
  return {
    // Preserve the age of cached local readings when joining or changing sharing preferences.
    publish(sample: Telemetry | null, ageMs = 0) {
      if (!joined || (sample && clockExpired())) return
      send({ type: 'telemetry', sample, observedAt: sample ? observation(ageMs) : undefined })
    },
    // Only a newly observed local call can be shared.
    sighting(sighting: RoomSighting): boolean {
      const normalized = roomSighting(sighting);
      if (!joined || !combat || !normalized || clockExpired()) return false
      return send({ type: 'sighting', sighting: normalized, observedAt: observation(0) })
    },
    kills(kills: number | null) {
      if (joined && combat) send({ type: "kills", kills });
    },
    close() {
      joined = false;
      socket.close();
    },
  };
}
