import type { ClientMessage, RoomSighting, ServerMessage, Telemetry } from '../shared/protocol.ts'
import { createRoomKey, displayName, isRoomKey, roomSighting, SOCKET_PATH, SOCKET_PROTOCOL } from '../shared/protocol.ts'

export type SquadStatus = "connecting" | "joined" | "disconnected";

export function inviteKey(url = new URL(location.href)): string | null {
  const key = new URLSearchParams(url.hash.slice(1)).get("room");
  return isRoomKey(key) ? key : null;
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

  /** Deliver messages from the current socket after processing any welcome. */
  onMessage: (message: ServerMessage) => void;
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

  socket.addEventListener('open', () => send({ type: 'join', name, reconnectToken }))
  socket.addEventListener("message", (event: MessageEvent<string>) => {
    const message = JSON.parse(event.data) as ServerMessage;
    if (message.type === "welcome") {
      joined = true;
      combat = Object.hasOwn(message, "kills");
      options.onStatus("joined");
    }
    options.onMessage(message);
  });
  socket.addEventListener('close', event => {
    joined = false;
    options.onStatus('disconnected', event.code)
  });
  return {
    publish(sample: Telemetry | null) {
      if (joined) send({ type: "telemetry", sample });
    },
    sighting(sighting: RoomSighting): boolean {
      const normalized = roomSighting(sighting);
      if (!joined || !combat || !normalized) return false;
      return send({ type: "sighting", sighting: normalized });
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
