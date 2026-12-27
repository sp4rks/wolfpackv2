import { describe, expect, mock, spyOn, test } from 'bun:test'

import { healthMetrics } from '../src/shared/health.ts'
import { matchMap } from '../src/client/map-recognition.ts'
import { normalizeTelemetry, readTelemetry } from "../src/client/telemetry.ts";
import { createRoomKey, isRoomKey, parseClientMessage, roomSighting } from "../src/shared/protocol.ts";
import { connectSquad, inviteKey, inviteUrl } from "../src/client/squad.ts";
import { addHistory, altitude, bearing, climb, climbAngle, defaults, emptyHistories, preferences, speed, temperature } from "../src/client/derived.ts";
import { altitudeConflict, altitudeDropTracker, isCalloutMessage, mergeSighting, normalizeChat, parseSighting, stripGameColors } from "../src/client/chat.ts";
import { escapeInvisible, sightingDiagnostics } from "../src/client/diagnostics.ts";
import { diagnostics, diagnosticsBatch } from "../src/worker/diagnostics.ts";
import { CONTACT_LIMIT, contactCrop, mapContacts, mapGeneration, mapMetadata, watchMap } from "../src/client/map.ts";

const sampleOwn = { aircraft: "test", iasKph: 286, tasKph: 304, altitudeM: 2450, headingDeg: 74, climbMps: 4.2, throttlePct: 87, waterTempC: 91, oilTempC: 78, propPitch: null, manifoldPressure: null };

test("combat payloads are bounded and stripped; height enrichment cannot persist or cross incompatible calls", () => {
  const report = { player: "Enemy", aircraft: "Plane", grid: "D4", altitudeM: 4000, reporter: "Pilot" };
  const parsed = parseClientMessage(JSON.stringify({ type: "sighting", sighting: { ...report, raw: "secret", time: 99 } }));
  expect(parsed).toEqual({ type: "sighting", sighting: report });
  expect(roomSighting({ ...report, reporter: "<unsafe>", raw: "secret" })).toEqual({ ...report, reporter: null });
  expect(parseClientMessage(JSON.stringify({ type: "sighting", sighting: { ...report, reporter: "<unsafe>" } }))).toEqual({ type: "sighting", sighting: { ...report, reporter: null } });
  expect(parseClientMessage(JSON.stringify({ type: "sighting", sighting: { ...report, grid: "bad[]" } }))).toBeNull();
  expect(parseClientMessage(JSON.stringify({ type: "sighting", sighting: { ...report, player: "<script>" } }))).toBeNull();
  for (const kills of [-1, 1.5, 100001, "1"]) expect(parseClientMessage(JSON.stringify({ type: "kills", kills }))).toBeNull();
  expect(parseClientMessage('{"type":"kills","kills":null}')).toEqual({ type: "kills", kills: null });
  const rich = { ...report, key: "enemy", receivedAt: 1000 };
  const incomplete = { ...rich, altitudeM: null, receivedAt: 2000 };
  expect(mergeSighting(rich, incomplete).altitudeM).toBe(4000);
  expect(mergeSighting(incomplete, { ...rich, receivedAt: 2000 }).altitudeM).toBe(4000);
  expect(mergeSighting(mergeSighting(rich, incomplete), { ...incomplete, receivedAt: 10000 }).altitudeM).toBeNull();
  expect(mergeSighting(rich, { ...incomplete, grid: "E4" }).altitudeM).toBeNull();
  expect(mergeSighting(rich, { ...incomplete, reporter: "Other" }).altitudeM).toBeNull();
  expect(mergeSighting({ ...rich, reporter: "=TAG= <color=red>Pilot</color>" }, incomplete).altitudeM).toBe(4000);
});

test('grid and altitude keep separate observation times across compatible echoes', () => {
  const rich = {
    key: 'enemy', player: 'Enemy', aircraft: 'Plane', grid: 'D4', altitudeM: 4000, reporter: 'Pilot', receivedAt: 1000,
  }
  const bare = { ...rich, grid: null, altitudeM: null, receivedAt: 9000 }
  const carried = mergeSighting(rich, bare)

  expect(carried).toMatchObject({ grid: 'D4', altitudeM: 4000, gridAt: 1000, altitudeAt: 1000, receivedAt: 9000 })
  expect(mergeSighting(carried, { ...bare, receivedAt: 9001 })).toMatchObject({ grid: null, altitudeM: null })
  expect(mergeSighting({ ...rich, receivedAt: 9000 }, { ...bare, receivedAt: 1000 }))
    .toMatchObject({ grid: 'D4', altitudeM: 4000, receivedAt: 1000 })
  const newHeight = mergeSighting(rich, { ...bare, altitudeM: 4100 })
  const newGrid = mergeSighting(rich, { ...bare, grid: 'D4' })

  expect(mergeSighting(newHeight, { ...bare, receivedAt: 9001 })).toMatchObject({ grid: null, altitudeM: 4100 })
  expect(mergeSighting(newGrid, { ...bare, receivedAt: 9001 })).toMatchObject({ grid: 'D4', altitudeM: null })

  for (const conflict of [{ key: 'other' }, { aircraft: 'Other' }, { reporter: 'Wing' }, { receivedAt: 9001 }]) {
    expect(mergeSighting(rich, { ...bare, ...conflict })).toMatchObject({ grid: null, altitudeM: null })
  }
  const anonymous = mergeSighting(rich, { ...bare, reporter: null, receivedAt: 1500 })

  expect(mergeSighting(anonymous, { ...bare, reporter: 'Wing' })).toMatchObject({ grid: null, altitudeM: null })
})

test("altitudeConflict names each reason merges previously conflated, and callout detection is bounded", () => {
  const rich = { key: "enemy", player: "Enemy", aircraft: "Plane", grid: "D4", altitudeM: 4000, reporter: "Pilot", receivedAt: 1000 };
  const incomplete = { ...rich, altitudeM: null, receivedAt: 2000 };
  expect(altitudeConflict(rich, incomplete)).toBeNull();
  expect(altitudeConflict({ ...rich, aircraft: "Other" }, { ...incomplete, aircraft: "Different", grid: "E4" })).toBe("aircraft");
  expect(altitudeConflict(rich, { ...incomplete, grid: "E4" })).toBe("grid");
  expect(altitudeConflict(rich, { ...incomplete, reporter: "Other" })).toBe("reporter");
  expect(altitudeConflict(rich, { ...incomplete, receivedAt: 10000 })).toBe("age");
  expect(altitudeConflict({ ...rich, receivedAt: 5000, altitudeAt: 1000 }, { ...incomplete, receivedAt: 9500 })).toBe("age");
  expect(altitudeConflict(incomplete, { ...incomplete, receivedAt: 3000 })).toBeNull();
  expect(altitudeConflict(rich, { ...rich, receivedAt: 2000 })).toBeNull();
  expect(altitudeConflict({ ...rich, reporter: "=TAG= <color=red>Pilot</color>" }, incomplete)).toBeNull();
  expect(altitudeConflict(undefined, incomplete)).toBeNull();
  for (const verb of ["I'm attacking", "Assaulting", "Starting combat with", "Engaging with", "Attack", "Destroy", "Eliminate", "Someone, attack"]) {
    expect(isCalloutMessage(`<color=red>${verb} Target(Plane)!</color>`)).toBe(true);
  }
  expect(isCalloutMessage("report ALT. 3000 m")).toBe(true);
  expect(isCalloutMessage("halt. 3000 m")).toBe(false);
  expect(isCalloutMessage("hello")).toBe(false);
  expect(isCalloutMessage("Attacker spotted")).toBe(false);
  expect(isCalloutMessage("Attention to the designated grid square! [F7]")).toBe(false);
});

test("altitude drop tracker records each distinct pair once, clears, and evicts the oldest", () => {
  const rich = { key: "enemy", player: "Enemy", aircraft: "Plane", grid: "D4", altitudeM: 4000, reporter: "Pilot", receivedAt: 1000 };
  const incomplete = { ...rich, altitudeM: null, receivedAt: 2000 };
  const tracker = altitudeDropTracker();
  // The same pair seen by a later rebuild must not emit a second altitude-dropped event.
  expect(tracker.seen(rich, incomplete, "grid")).toBe(false);
  expect(tracker.seen(rich, incomplete, "grid")).toBe(true);
  expect(tracker.seen(rich, { ...incomplete, receivedAt: 3000 }, "grid")).toBe(false);
  expect(tracker.seen(rich, incomplete, "aircraft")).toBe(false);
  expect(tracker.seen({ ...rich, receivedAt: 5000, altitudeAt: 1000 }, incomplete, "age")).toBe(false);
  expect(tracker.seen({ ...rich, receivedAt: 5000, altitudeAt: 2000 }, incomplete, "age")).toBe(false);
  tracker.clear();
  expect(tracker.seen(rich, incomplete, "grid")).toBe(false);
  expect(tracker.seen(rich, incomplete, "grid")).toBe(true);

  const bounded = altitudeDropTracker(2);
  expect(bounded.seen(rich, { ...incomplete, receivedAt: 2000 }, "grid")).toBe(false);
  expect(bounded.seen(rich, { ...incomplete, receivedAt: 3000 }, "grid")).toBe(false);
  expect(bounded.seen(rich, { ...incomplete, receivedAt: 4000 }, "grid")).toBe(false);
  // The oldest entry was evicted, so its pair is treated as new again.
  expect(bounded.seen(rich, { ...incomplete, receivedAt: 2000 }, "grid")).toBe(false);
  expect(bounded.seen(rich, { ...incomplete, receivedAt: 2000 }, "grid")).toBe(true);
});

test("combat publication is gated by the nullable welcome capability", () => {
  const oldSocket = globalThis.WebSocket, oldLocation = globalThis.location;
  let last!: FakeSocket;
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1; bufferedAmount = 0; sent: unknown[] = [];
    constructor() { super(); last = this; }
    send(value: string) { this.sent.push(JSON.parse(value)); }
    close() {}
    message(value: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
  }
  try {
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://localhost" } });
    const connect = () => connectSquad({ roomKey: "a".repeat(32), name: "Pilot", onStatus() {}, onMessage() {} });
    const report = { player: "Target", aircraft: "Plane", grid: null, altitudeM: null, reporter: null };
    const old = connect(); last.message({ type: "welcome", selfId: "1", members: [] });
    old.kills(1); expect(old.sighting(report)).toBe(false);
    expect(last.sent).toEqual([]);
    const current = connect(); last.message({ type: "welcome", selfId: "1", members: [], kills: null });
    current.kills(0); expect(current.sighting(report)).toBe(true);
    expect(last.sent).toEqual([{ type: "kills", kills: 0 }, { type: "sighting", sighting: report }]);
    last.readyState = 0; expect(current.sighting(report)).toBe(false);
    last.readyState = 1; last.bufferedAmount = 8192; expect(current.sighting(report)).toBe(false);
    expect(last.sent).toHaveLength(2);
  } finally {
    globalThis.WebSocket = oldSocket;
    Object.defineProperty(globalThis, "location", { configurable: true, value: oldLocation });
  }
});

describe("dashboard readings and settings", () => {
  test("sharing defaults on and survives validated saved preferences", () => {
    expect(preferences({}).shareInstruments).toBe(true);
    expect(preferences({ shareInstruments: false }).shareInstruments).toBe(false);
    expect(preferences({ shareInstruments: "false" }).shareInstruments).toBe(true);
  });
  test("sighting diagnostics default off and survives validated saved preferences", () => {
    expect(defaults.diagnostics).toBe(false);
    expect(preferences({}).diagnostics).toBe(false);
    expect(preferences({ diagnostics: true }).diagnostics).toBe(true);
    expect(preferences({ diagnostics: false }).diagnostics).toBe(false);
    expect(preferences({ diagnostics: "true" }).diagnostics).toBe(false);
  });
  test("converts units, preserves missing readings, and validates stored preferences", () => {
    const prefs = preferences({ speed: "mph", altitude: "ft", climb: "ftmin", temp: "f", distance: "nm", player: "  Ace  " });
    expect(prefs.player).toBe("Ace");
    expect(speed(100, prefs)).toBe(new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(62.1371));
    expect(altitude(100, prefs)).toBe(new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(328.084));
    expect(climb(1, prefs)).toBe("+197");
    expect(temperature(100, prefs)).toBe("212");
    expect(speed(null, prefs)).toBe("—");
    expect(preferences({ speed: "invalid", player: "bad\u0000name", endpoint: "https://elsewhere" })).toEqual(defaults);
  });
  test("derives compass and meaningful IAS-based angle", () => {
    expect(bearing(null)).toBe("—");
    expect(bearing(359)).toBe("359° N");
    expect(bearing(-90)).toBe("270° W");
    expect(bearing(74)).toBe("074° ENE");
    expect(climbAngle(0, 4)).toBeNull();
    expect(climbAngle(null, 4)).toBeNull();
    expect(climbAngle(360, 10)).toBeCloseTo(5.7106, 3);
  });
  test("histories are bounded and break on missing data", () => {
    const history = emptyHistories();
    for (let i = 0; i < 20; i++) addHistory(history, { ...sampleOwn, iasKph: i });
    expect(history.iasKph).toHaveLength(12);
    expect(history.iasKph[0]).toBe(8);
    addHistory(history, { ...sampleOwn, iasKph: null });
    expect(history.iasKph).toEqual([]);
    expect("headingDeg" in history).toBe(false);
  });
});

test('map fingerprints reject low contrast, unknown and ambiguous samples and group variants', () => {
  // Expand a row-major fingerprint to an opaque grayscale image.
  const sample = (bits: bigint, light = 255) => {
    const rgba = new Uint8ClampedArray(256)

    for (let i = 0; i < 64; i++) {
      const value = bits & (1n << BigInt(63 - i)) ? light : 0

      rgba.set([value, value, value, 255], i * 4)
    }

    return rgba
  }

  expect(matchMap(sample(0x080503071f1f0f8fn))).toBe('Ruhr')
  expect(matchMap(sample(0x080502071f1f0f8fn))).toBe('Ruhr')
  expect(matchMap(sample(0xf8f8f8f0f8f8fcfcn))).toBe('Sinai')
  expect(matchMap(sample(0xfcf8f0e0f8f8fcfcn))).toBeNull() // Halfway between Sinai and Sicily.
  expect(matchMap(sample(0x080503071f1f0f8fn, 1))).toBeNull()
  expect(matchMap(sample(0n))).toBeNull()
  expect(matchMap(sample(0xaaaaaaaaaaaaaaaan))).toBeNull()
})

describe("game map metadata", () => {
  test("uses only explicit name and valid full map bounds in metres", () => {
    expect(mapMetadata({ map_name: " Valley ", map_min: ["-1000", 500], map_max: [3000, "2500"] })).toEqual({ name: "Valley", areaKm2: 8 });
    expect(mapMetadata({ map_min: [0, 0], map_max: [1000, 2000] })).toEqual({ name: null, areaKm2: 2 });
    for (const bounds of [
      {}, { map_min: [0, 0], map_max: [0, 1000] }, { map_min: [1, 0], map_max: [0, 1000] },
      { map_min: ["", 0], map_max: [1000, 1000] }, { map_min: [0, 0], map_max: ["Infinity", 1000] },
      { map_min: [0, 0], map_max: [1e308, 1e308] },
    ]) expect(mapMetadata(bounds).areaKm2).toBeNull();
    expect(mapMetadata({ map_name: " ", map_generation: 7 })).toEqual({ name: null, areaKm2: null });
  });
  test("fits and clamps normalized contact crops with bounded zoom", () => {
    const contact = (x: number, y: number) => ({ kind: "own" as const, x, y });
    expect(contactCrop(null)).toEqual({ x: 0, y: 0, size: 1 });
    expect(contactCrop([])).toEqual({ x: 0, y: 0, size: 1 });
    expect(contactCrop([contact(0, 1)])).toEqual({ x: 0, y: .75, size: .25 });
    const crop = contactCrop([contact(.25, .75), contact(.75, .25)]);
    expect(crop.size).toBeCloseTo(.625); expect(crop.x).toBeCloseTo(.1875); expect(crop.y).toBeCloseTo(.1875);
    expect(contactCrop([contact(0, 0), contact(1, 1)])).toEqual({ x: 0, y: 0, size: 1 });
  });
  test("accepts numeric generations only and rejects invalid or absent status", () => {
    expect(mapGeneration({ map_generation: "12" })).toBe(12);
    expect(mapGeneration({ valid: true, map_generation: 0 })).toBe(0);
    for (const input of [null, {}, { valid: false, map_generation: 2 }, { valid: "true", map_generation: 1 }, { map_generation: "-1" }, { map_generation: "1?x=y" }, { map_generation: 1.5 }, { map_generation: Infinity }]) {
      expect(mapGeneration(input)).toBeNull();
    }
  });
  test("normalizes aircraft contacts conservatively, including real game colours", () => {
    const aircraft = (data: object) => ({ type: "aircraft", x: .25, y: .75, icon: "Fighter", ...data });
    expect(mapContacts([
      aircraft({ color: "#185AFF", "color[]": [24, 90, 255] }),
      aircraft({ color: "#145CFF" }), aircraft({ "color[]": [36, 217, 33] }),
      aircraft({ color: "#fa3200", "color[]": [250, 50, 0] }),
      aircraft({ icon: "Player", color: "#fa3200" }), aircraft({ icon: "Player", color: "unknown" }),
      aircraft({ color: "#ffff00" }), aircraft({ color: "#185AFF", "color[]": [250, 50, 0] }),
      aircraft({ color: "#185AFF", "color[]": [1, 2] }), aircraft({ color: "#185AFF00" }),
      aircraft({ "color[]": [255, 0, -1] }), aircraft({ color: "#185AFF", x: "0.5" }),
      aircraft({ color: "#185AFF", x: Infinity }), aircraft({ color: "#185AFF", y: NaN }),
      aircraft({ color: "#185AFF", y: -.01 }), aircraft({ color: "#185AFF", x: 1.01 }),
      { type: "ground_model", x: .5, y: .5, color: "#fa3200" },
    ])).toEqual([
      { kind: "friendly", x: .25, y: .75 }, { kind: "friendly", x: .25, y: .75 },
      { kind: "friendly", x: .25, y: .75 }, { kind: "enemy", x: .25, y: .75 },
      { kind: "own", x: .25, y: .75 }, { kind: "own", x: .25, y: .75 },
    ]);
    expect(mapContacts([])).toEqual([]);
    expect(mapContacts({})).toBeNull();
    expect(mapContacts(Array.from({ length: CONTACT_LIMIT + 10 }, () => aircraft({ color: "#fa3200", x: 0, y: 1 })))?.length).toBe(CONTACT_LIMIT);
  });
  test("map reads are bounded, sequential, and never dispatch after abort", async () => {
    const original = globalThis.fetch;
    const calls: Array<{ url: string; options: RequestInit & { targetAddressSpace?: string } }> = [];
    let release: ((value: Response) => void) | undefined;
    try {
      globalThis.fetch = ((url: string | URL | Request, options: RequestInit) => {
        calls.push({ url: String(url), options });
        if (String(url).endsWith("/map_obj.json")) return new Promise<Response>(resolve => { release = resolve; });
        return Promise.resolve(Response.json({ map_generation: 7 }));
      }) as typeof fetch;
      const updates: string[] = [];
      const stop = watchMap(update => updates.push(update.status), update => updates.push(update.status));
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(calls.map(c => c.url)).toEqual(["http://127.0.0.1:8111/map_info.json", "http://127.0.0.1:8111/map_obj.json"]);
      expect(calls.every(({ options }) => options.mode === "cors" && options.credentials === "omit" && options.cache === "no-store" && options.redirect === "error" && options.targetAddressSpace === "loopback" && options.signal)).toBe(true);
      expect(updates).toEqual(["ready"]);
      stop();
      release!(Response.json([]));
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(updates).toEqual(["ready"]);
      expect(calls).toHaveLength(2);
    } finally { globalThis.fetch = original; }
  });
  test("map metadata recheck preserves invalid, waiting and unreachable outcomes", async () => {
    const original = globalThis.fetch;
    try {
      for (const [response, expected] of [[{ valid: false }, "invalid"], [{}, "waiting"], [null, "unreachable"]] as const) {
        const calls: string[] = [], updates: string[] = [];
        let notify: (() => void) | undefined;
        const done = new Promise<void>(resolve => { notify = resolve; });
        globalThis.fetch = ((url: string | URL | Request) => {
          const path = new URL(String(url)).pathname;
          calls.push(path);
          if (calls.length === 3 && response === null) return Promise.reject(new Error("offline"));
          return Promise.resolve(Response.json(path === "/map_obj.json" ? [] : calls.length === 1 ? { map_generation: 4 } : response));
        }) as typeof fetch;
        const stop = watchMap(update => { updates.push(update.status); if (updates.length === 2) notify!(); }, () => updates.push("contacts"));
        await done;
        stop();
        expect(calls).toEqual(["/map_info.json", "/map_obj.json", "/map_info.json"]);
        expect(updates).toEqual(["ready", expected]);
      }
    } finally { globalThis.fetch = original; }
  });
});

describe("flight data", () => {
  test("normalizes only valid, allowlisted aircraft fields", () => {
    expect(normalizeTelemetry(
      { valid: true, "IAS, km/h": 200, "H, m": 1200, "pitch 1, deg": 23, "manifold pressure 1, atm": 1.2, chat: "secret" },
      { valid: true, army: "air", type: "p_51", compass: -5, enemy: 42 },
    )).toEqual({
      aircraft: "p_51", iasKph: 200, tasKph: null, altitudeM: 1200,
      climbMps: null, headingDeg: 355, throttlePct: null, oilTempC: null,
      waterTempC: null, propPitch: 23, manifoldPressure: 1.2,
    });
  });

  test("handles absent and invalid status, keys, and values", () => {
    expect(normalizeTelemetry(null, null)).toBeNull();
    expect(normalizeTelemetry({ valid: false, "IAS, km/h": 200 }, { valid: false, compass: 2 })).toBeNull();
    expect(normalizeTelemetry({ "IAS, km/h": 2 }, {})).toBeNull();
    expect(normalizeTelemetry({ valid: true, "IAS, km/h": 3 }, { valid: true, army: "tank" })).toBeNull();
    expect(normalizeTelemetry({ valid: true, "Vy, m/s": 4, "IAS, km/h": Infinity }, null)?.climbMps).toBe(4);
    expect(normalizeTelemetry(null, { valid: true, type: "air", compass: "4" })).toBeNull();
  });

  test("reads only both loopback endpoints and rejects HTTP errors", async () => {
    const calls: [string, RequestInit][] = [];
    const fetcher = (async (url: string | URL | Request, options?: RequestInit) => {
      calls.push([String(url), options!]);
      return Response.json(String(url).endsWith("/state")
        ? { valid: true, "IAS, km/h": 12 } : { valid: false });
    }) as typeof fetch;
    expect((await readTelemetry(new AbortController().signal, fetcher))?.iasKph).toBe(12);
    expect(calls.map(([url]) => url).sort()).toEqual(["http://127.0.0.1:8111/indicators", "http://127.0.0.1:8111/state"]);
    expect(calls.every(([, options]) => options.credentials === "omit" && options.mode === "cors")).toBe(true);
    await expect(readTelemetry(new AbortController().signal, (async () => new Response("", { status: 503 })) as typeof fetch)).rejects.toThrow("503");
  });
});

describe("protocol", () => {
  test("invite uses a 128-bit key only in the fragment", () => {
    const key = createRoomKey();
    expect(isRoomKey(key)).toBe(true);
    const url = inviteUrl(key, "https://example.com");
    expect(url.pathname + url.search).toBe("/");
    expect(inviteKey(url)).toBe(key);
    expect(inviteKey(new URL("https://example.com/#room=bad"))).toBeNull();
  });
  test("validates names and allowlists samples", () => {
    expect(parseClientMessage('{"type":"join","name":"  Ace  "}')).toEqual({ type: "join", name: "Ace" });
    expect(parseClientMessage('{"type":"join","name":"\\u0000"}')).toBeNull();
    expect(parseClientMessage('{"type":"join","name":"Ace","reconnectToken":"invalid"}')).toBeNull()
    expect(parseClientMessage("x".repeat(2049))).toBeNull();
    expect(parseClientMessage('{"type":"telemetry","sample":{"enemy":2}}')).toBeNull();
    expect(parseClientMessage('{"type":"telemetry","sample":{"iasKph":100,"enemy":2}}')).toEqual({
      type: "telemetry",
      sample: { aircraft: null, iasKph: 100, tasKph: null, altitudeM: null, climbMps: null, headingDeg: null, throttlePct: null, oilTempC: null, waterTempC: null, propPitch: null, manifoldPressure: null },
    });
    expect(parseClientMessage('{"type":"telemetry","sample":null}')).toEqual({ type: "telemetry", sample: null });
  });
});

describe("game chat reports", () => {
  const message = (msg: string, extra = {}) => ({ id: 1, msg, sender: "Scout", channel: "Team", enemy: false, receivedAt: 100, ...extra });
  test("recognizes only documented target callouts and preserves full names", () => {
    for (const prefix of ["I'm attacking", "Assaulting", "Starting combat with", "Engaging with", "Attack", "Destroy", "Eliminate", "Someone, attack"]) {
      expect(parseSighting(message(`${prefix} =V3PER= *BlazingTiger552(F4U)!`))?.player).toBe("=V3PER= *BlazingTiger552");
    }
    expect(parseSighting(message("Engaging with Canniballistic(P-40F)! [D4, alt. 4200 m]"))).toMatchObject({ grid: "D4", altitudeM: 4200, reporter: "Scout" });
    expect(parseSighting(message("Attack Ace(Plane)!", { sender: "<color=red>Scout</color>" }))?.reporter).toBe("Scout");
    expect(parseSighting(message("Someone, attack Abscon (P-40F)!"))).toMatchObject({ player: "Abscon", grid: null, altitudeM: null });
    expect(parseSighting(message("Attack Ace(Plane (Mk II))! <color=@red>[B4, alt. 2,100 ft]</color>"))).toMatchObject({ aircraft: "Plane (Mk II)", grid: "B4", altitudeM: 640.08 });
    expect(parseSighting(message("Attack Ace(Plane)! [B4, alt. +2 100 m]"))?.altitudeM).toBe(2100);
    expect(parseSighting(message("Attack Ace(Plane)! [B4, alt. -1 000 ft]"))?.altitudeM).toBe(-304.8);
    expect(parseSighting(message("Attack Ace(Plane)! [B4, alt. 12 34 m]"))?.altitudeM).toBeNull();
    expect(parseSighting(message("Attack Ace(Plane)! [B4, alt. rubbish]"))).toMatchObject({ grid: "B4", altitudeM: null });
    expect(parseSighting(message("Attack Ace(Plane)! [B4]"))?.grid).toBe("B4");
    for (const bad of ["Attention to the designated grid square! [F7]", "Someone said Attack Ace(Plane)!", "Attack my target(Plane)!", "Attack Ace(Plane)! trailing", "<script>Attack Ace(Plane)!</script>"]) expect(parseSighting(message(bad))).toBeNull();
    expect(parseSighting(message("Attack Ace(Plane)!", { enemy: true }))).toBeNull();
    expect(parseSighting(message("Attack Ace(Plane)!", { receivedAt: null }))).toBeNull();
  });
  test("bounds, sorts and deduplicates game messages", () => {
    expect(normalizeChat([{ id: 2, msg: "two", mode: "team" }, { id: 1, msg: "one", sender: "Scout", enemy: false }, { id: 2, msg: "duplicate" }, { id: -1, msg: "bad" }, { id: 3, msg: "x".repeat(4097) }])).toMatchObject([{ id: 1, sender: "Scout" }, { id: 2, msg: "two", channel: "team" }]);
    expect(() => normalizeChat({})).toThrow();
    const backlog = normalizeChat(Array.from({ length: 2500 }, (_, i) => ({ id: 2500 - i, msg: `Message ${i}` })));
    expect(backlog).toHaveLength(200);
    expect(backlog[0]?.id).toBe(2301);
    expect(backlog.at(-1)?.id).toBe(2500);
  });
  test("removes game color tags but retains unrelated markup literally", () => {
    expect(stripGameColors('<color=@red>Hello</color> <img src=x onerror=alert(1)>')).toBe('Hello <img src=x onerror=alert(1)>');
  });
});

test('Vy retries transient failures while active and caches definitive misses', async () => {
  const { climbSpeedLookup } = await import('../src/client/climb-speed.ts')
  const { fetch, setTimeout, clearTimeout } = globalThis
  const timers = new Map<number, { run: () => void; delay: number }>()
  let id = 0
  let available = false
  const lookup = climbSpeedLookup(() => {})

  try {
    globalThis.setTimeout = ((run: () => void, delay: number) => {
      timers.set(++id, { run, delay })

      return id
    }) as unknown as typeof setTimeout
    globalThis.clearTimeout = ((key: number) => timers.delete(key)) as unknown as typeof clearTimeout
    globalThis.fetch = (async (url: string) => {
      if (url.endsWith('unknown')) return Response.json({ normalKph: null, wepKph: null })

      return available ? Response.json({ normalKph: 240, wepKph: 255 }) : new Response(null, { status: 503 })
    }) as typeof fetch
    lookup.setActive(['bf-109f-4'])

    const delays = [2000, 4000, 8000, 16000, 32000, 60000, 60000]

    for (const [index, delay] of delays.entries()) {
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      lookup.setActive(['bf-109f-4'])
      expect(timers.size).toBe(1)
      const [key, retry] = [...timers][0]!

      expect(retry.delay).toBe(delay)
      timers.delete(key)
      available = index === delays.length - 1
      retry.run()
    }
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(lookup.get('bf-109f-4')).toMatchObject({ normalKph: 240, wepKph: 255 })
    available = false
    lookup.setActive(['another'])
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    lookup.setActive(['unknown'])
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect([...timers.values()].map(t => t.delay)).toEqual([300_000])
    lookup.setActive([])
    expect(timers.size).toBe(0)
  } finally {
    Object.assign(globalThis, { fetch, setTimeout, clearTimeout })
  }
})

test('IAS display conversions leave the tolerance, WEP fallback and colors in game units', async () => {
  const { iasComparison } = await import('../src/client/climb-speed.ts')
  const reference = { normalKph: 245, wepKph: null }
  const knots = { ...defaults, speed: 'kn' as const }
  const onTarget = iasComparison(247, 110, reference, knots)
  const below = iasComparison(242.9, 110, reference, knots)

  expect(onTarget?.description).toBe('within 1.1 kn of your aircraft’s 100% Vy (132 kn); WEP reference unavailable.')
  expect(below?.description).toBe('1.1 kn below your aircraft’s 100% Vy (132 kn); WEP reference unavailable.')
  expect(onTarget?.color).toBe(iasComparison(245, 110, reference, defaults)?.color)
  expect(below?.color).toBe(iasComparison(242.9, 110, reference, defaults)?.color)
})

test("Vy comparison and compass fallback are truthful", async () => {
  const { iasComparison } = await import("../src/client/climb-speed.ts");

  expect(iasComparison(230, 100, { normalKph: 230, wepKph: 240 }, defaults)?.description).toContain('100%')
  expect(iasComparison(240, 101, { normalKph: 230, wepKph: 240 }, defaults)?.description).toContain('WEP')
  expect(iasComparison(240, 101, { normalKph: 230, wepKph: null }, defaults)?.description)
    .toContain('WEP reference unavailable')
  expect(iasComparison(null, 100, { normalKph: 230, wepKph: 240 }, defaults)).toBeNull()
  expect(iasComparison(230, 100, { normalKph: null, wepKph: 240 }, defaults)).toBeNull()
  const estimate = { normalKph: null, wepKph: null, estimatedKph: 217 };

  for (const throttle of [100, 110]) {
    const comparison = iasComparison(220, throttle, estimate, defaults)

    expect(comparison?.description).toBe("3.0 km/h above your aircraft’s estimated sea-level Vy (217 km/h).");
    expect(comparison?.description).not.toMatch(/100%|WEP/);
    expect(comparison?.color).toBe(iasComparison(220, 100, estimate, defaults)?.color)
  }
  expect(iasComparison(230, 100, { normalKph: 230, wepKph: null, estimatedKph: 217 }, defaults)?.description)
    .toContain('100%')
  expect(normalizeTelemetry({ valid: true, "IAS, km/h": 1 }, { valid: true, compass1: 0 })?.headingDeg).toBe(0);
  expect(normalizeTelemetry({ valid: true, "IAS, km/h": 1 }, { valid: true, compass1: -90 })?.headingDeg).toBe(270);
});

test('public profile lookup paces a burst, promotes the selected player and admits new names after 100', async () => {
  const { statsLookup } = await import('../src/client/player-stats.ts')
  const { jest } = await import('bun:test')
  const original = globalThis.fetch
  const requests: { name: string; at: number }[] = []
  const result = { updated: '2026-10-12', modes: [{ mode: 'r', battles: 22, killsPerBattle: 1, airKd: 2 }] }
  const lookup = statsLookup(() => {})

  jest.useFakeTimers()
  globalThis.fetch = (async (_url, options) => {
    requests.push({ name: JSON.parse(String(options?.body)).nickname, at: performance.now() })

    return Response.json(result)
  }) as typeof fetch
  try {
    for (let i = 1; i <= 22; i++) lookup.add('PilotName' + i)
    lookup.add('=TAG= PILOTNAME22')
    lookup.add('PilotName22@live')
    lookup.select('pilotname22')
    await jest.advanceTimersByTimeAsync(90_000)
    expect(requests.map(r => r.name).slice(0, 2)).toEqual(['PilotName1', 'PilotName22'])
    expect(requests).toHaveLength(23)
    expect(requests[19]!.at - requests[0]!.at).toBeGreaterThan(60_000)
    expect(lookup.get('=TAG= PILOTNAME22')).toEqual(result)
    expect(lookup.get('PilotName22@psn')).toBeUndefined()

    for (let i = 23; i <= 123; i++) lookup.add('PilotName' + i)
    lookup.select('PilotName123')
    await jest.advanceTimersByTimeAsync(4000)
    expect(requests.at(-1)?.name).toBe('PilotName123')
    expect(lookup.get('PilotName1')).toBeUndefined()
    expect(lookup.get('PilotName23')).toBeUndefined()
    lookup.clear()
    lookup.select('PilotName123')
    await jest.advanceTimersByTimeAsync(90_000)
    expect(requests).toHaveLength(25)
  } finally {
    lookup.clear()
    globalThis.fetch = original
    jest.useRealTimers()
  }
})

test('public profile lookup backs off on limits and retries transient failures only once', async () => {
  const { statsLookup } = await import('../src/client/player-stats.ts')
  const { jest } = await import('bun:test')
  const original = globalThis.fetch
  const names: string[] = []
  const lookup = statsLookup(() => {})

  jest.useFakeTimers()
  globalThis.fetch = (async (_url, options) => {
    const name = JSON.parse(String(options?.body)).nickname

    names.push(name)
    if (names.length === 1) return new Response(null, { status: 429 })
    if (name === 'Limited') return Response.json({ updated: null, modes: [] })

    return Response.json({ retryable: name !== 'Private' }, { status: 503 })
  }) as typeof fetch
  try {
    lookup.add('Limited')
    lookup.add('Offline')
    lookup.add('Private')
    await jest.advanceTimersByTimeAsync(59_999)
    expect(names).toEqual(['Limited'])
    expect(lookup.get('LIMITED')).toBe('unavailable')
    await jest.advanceTimersByTimeAsync(120_000)
    expect(names).toEqual(['Limited', 'Limited', 'Offline', 'Private', 'Offline'])
    expect(lookup.get('Limited')).toEqual({ updated: null, modes: [] })
    expect(lookup.get('Offline')).toBe('unavailable')
    lookup.select('Offline')
    await jest.advanceTimersByTimeAsync(10_000)
    expect(names.filter(name => name === 'Offline')).toHaveLength(2)
    lookup.select('Offline')
    lookup.select('Offline')
    await jest.advanceTimersByTimeAsync(60_000)
    expect(names.filter(name => name === 'Offline')).toHaveLength(3)
    lookup.add('Cancel')
    await jest.advanceTimersByTimeAsync(1)
    lookup.clear()
    await jest.advanceTimersByTimeAsync(120_000)
    expect(names.filter(name => name === 'Cancel')).toHaveLength(1)
  } finally {
    lookup.clear()
    globalThis.fetch = original
    jest.useRealTimers()
  }
})

test('public profile requires three known zeros and rejects impossible calendar dates', async () => {
  const { publicStats } = await import('../src/shared/player-stats.ts')
  const zero = { mission: 0 }
  const valid = { mission: 200, kb_pvp_air: 0 }

  for (const unknown of [undefined, null, {}, { mission: '1743' }, { mission: -1 }, { mission: 1.5 }]) {
    expect(publicStats({ stats: { nick: 'Ace', a: unknown, r: zero, s: zero } }, 'Ace')).toBeNull()
  }
  expect(publicStats({ stats: { nick: 'Ace' } }, 'Ace')).toBeNull()
  expect(publicStats({ stats: { nick: 'Ace', a: zero, r: zero, s: zero } }, 'Ace')).toEqual({ updated: null, modes: [] })

  for (const last_stat of ['2026-02-29', '2026-04-31 00:00:00', '2026-13-01', '2026-00-01', 'not a date']) {
    expect(publicStats({ stats: { nick: 'Ace', last_stat, r: valid } }, 'Ace')).toEqual({
      updated: null, modes: [{ mode: 'r', battles: 200, killsPerBattle: 0, airKd: null }],
    })
  }
  expect(publicStats({ stats: { nick: 'Ace', last_stat: '2024-02-29 00:00:00', r: valid } }, 'Ace')?.updated)
    .toBe('2024-02-29')
})

test("public profile normalization and heuristic metrics", async () => {
  const { nickname, publicStats } = await import("../src/shared/player-stats.ts");
  const { statColour, experienceColour } = await import("../src/client/player-stats.ts");
  expect(preferences({}).playerStats).toBe(true);
  expect(preferences({ playerStats: false }).playerStats).toBe(false);
  expect(nickname("=TAG= Ace_1")).toBe("Ace_1");
  for (const name of ["*Ace", ".", "..", "123456", "Player123", "Player 1", "Player_1", "Player-1", "Player.1", "=TAG= Player 1", "../Ace", "Ace/name", "Ace@unknown", "Ace#x"]) expect(nickname(name)).toBeNull();
  for (const name of ["Ace Pilot", "Éclair", "A\u0301ce", "Ace@live", "Ace@psn", "Ace#123", "Ace@live#123", "Ace#123@psn"]) expect(nickname(name)).toBe(name);
  const payload = { stats: { nick: "Ace_1", last_stat: "2026-11-20 12:30:00", a: { mission: 10, kb_pvp_air: 1.2, kd_pvp_air: null }, r: { mission: 20, kb_pvp_air: 2, kd_pvp_air: 3 }, s: { mission: 0 } } };
  expect(publicStats(payload, "ace_1")).toEqual({ updated: "2026-11-20", modes: [{ mode: "a", battles: 10, killsPerBattle: 1.2, airKd: null }, { mode: "r", battles: 20, killsPerBattle: 2, airKd: 3 }] });
  expect(publicStats(payload, "Other")).toBeNull();
  expect(statColour(2, "kills", 19)).toBeNull(); expect(statColour(null, "kd", 50)).toBeNull();
  expect(statColour(0, "kills", 20)?.label).toBe("low"); expect(statColour(1, "kills", 20)?.label).toBe("typical"); expect(statColour(2, "kills", 20)?.label).toBe("high");
  expect(experienceColour(20)).toEqual({ color: "rgb(155, 38, 36)", label: "low" });
  expect(experienceColour(300)).toEqual({ color: "rgb(35, 100, 58)", label: "typical" });
  expect(experienceColour(1500)).toEqual({ color: "rgb(103, 43, 139)", label: "high" });
  expect(experienceColour(0)).toBeNull();
});

test("player stats endpoint forwards only a bounded nickname and honors provider privacy", async () => {
  const { playerStats } = await import("../src/worker/player-stats.ts");
  const originalFetch = globalThis.fetch;
  const seen: { url: string; init?: RequestInit }[] = [];
  let status = 200, noMissions = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), init });
    return Response.json({ stats: { nick: "Ace_1", last_stat: "2026-11-20 00:00:00", a: { mission: noMissions ? 0 : 22, kb_pvp_air: 1, kd_pvp_air: 2 }, r: { mission: 0 }, s: { mission: 0 }, secret: "not returned" } }, { status, headers: status === 302 ? { Location: "https://untrusted.example/collect" } : {} });
  }) as typeof fetch;
  const env = { PLAYER_STATS_LIMIT: { limit: async () => ({ success: true }) } } as any;
  const url = new URL("https://example.test/api/player-stats");
  const request = (body: string, origin = url.origin) => new Request(url, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body });
  try {
    expect((await playerStats(request('{"nickname":"Ace_1","position":"D4"}'), env, url)).status).toBe(400);
    expect((await playerStats(request('{"nickname":"Ace_1"}', "https://other.test"), env, url)).status).toBe(403);
    expect((await playerStats(request('{"nickname":"' + "a".repeat(600) + '"}'), env, url)).status).toBe(400);
    const response = await playerStats(request('{"nickname":"Ace_1"}'), env, url);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ updated: "2026-11-20", modes: [{ mode: "a", battles: 22, killsPerBattle: 1, airKd: 2 }] });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://www.thunderskill.com/en/stat/Ace_1/export/json");
    expect(seen[0]!.init?.headers).toBeUndefined(); expect(seen[0]!.init?.body).toBeUndefined();
    expect(seen[0]!.init?.redirect).toBe("manual");
    expect((await playerStats(request('{"nickname":".."}'), env, url)).status).toBe(400);
    expect((await playerStats(request('{"nickname":"Player 1"}'), env, url)).status).toBe(400);
    // A returned mismatched nickname stays unavailable, but the outbound path is safely encoded.
    expect((await playerStats(request('{"nickname":"Ace Pilot@live#123"}'), env, url)).status).toBe(503);
    expect(seen.at(-1)?.url).toBe("https://www.thunderskill.com/en/stat/Ace%20Pilot%40live%23123/export/json");
    noMissions = true;
    expect(await (await playerStats(request('{"nickname":"Ace_1"}'), env, url)).json()).toEqual({ updated: "2026-11-20", modes: [] });
    status = 429
    expect((await playerStats(request('{"nickname":"Ace_1"}'), env, url)).status).toBe(429)
    status = 503
    expect(await (await playerStats(request('{"nickname":"Ace_1"}'), env, url)).json()).toMatchObject({ retryable: true })
    status = 403
    const privateResponse = await playerStats(request('{"nickname":"Ace_1"}'), env, url)

    expect(privateResponse.status).toBe(503)
    expect(await privateResponse.json()).toMatchObject({ retryable: false })
    status = 404; expect((await playerStats(request('{"nickname":"Ace_1"}'), env, url)).status).toBe(503);
    status = 302;
    const beforeRedirect = seen.length;
    expect((await playerStats(request('{"nickname":"Ace_1"}'), env, url)).status).toBe(503);
    expect(seen).toHaveLength(beforeRedirect + 1);
    expect(seen.at(-1)?.init?.redirect).toBe("manual");
    for (const stats of [{ nick: 'Ace_1' }, { nick: 'Ace_1', r: { mission: '1743' } }]) {
      globalThis.fetch = (async () => Response.json({ stats })) as typeof fetch
      const malformed = await playerStats(request('{"nickname":"Ace_1"}'), env, url)

      expect(malformed.status).toBe(503)
      expect(await malformed.json()).toMatchObject({ retryable: false })
    }
    const limited = { PLAYER_STATS_LIMIT: { limit: async () => ({ success: false }) } } as any;
    expect((await playerStats(request('{"nickname":"Ace_1"}'), limited, url)).status).toBe(429);
  } finally { globalThis.fetch = originalFetch; }
});

test('valid lookups emit one bounded outcome without request or player data', async () => {
  const { playerStats } = await import('../src/worker/player-stats.ts')
  const url = new URL('https://example.test/api/player-stats?private=opaque')
  const points: unknown[] = []
  let allowed = true
  const totals: unknown[] = []
  const ctx = { waitUntil: mock(() => {}) }
  const env = {
    VERSION: { id: 'release-1' },
    FAILURES: {
      prepare: () => ({ bind: (...values: unknown[]) => values }),
      batch: async (rows: unknown[]) => totals.push(...rows),
    },
    ANALYTICS: { writeDataPoint: (point: unknown) => points.push(point) },
    PLAYER_STATS_LIMIT: { limit: async () => ({ success: allowed }) },
  }
  const originalFetch = globalThis.fetch
  const now = spyOn(Date, 'now').mockReturnValue(1000)

  // Exercise the real lookup handler with a synthetic client and no provider traffic.
  const lookup = (name = 'TestPilot') => playerStats(new Request(url, {
    method: 'POST', headers: { Origin: url.origin, 'CF-Connecting-IP': '192.0.2.12' },
    body: JSON.stringify({ nickname: name }),
  }), env as unknown as Env, url, ctx)

  // Check the entire payload so regressions cannot silently add identifying fields.
  const check = async (status: number, outcome: string, latency = 'lt_250ms') => {
    expect((await lookup()).status).toBe(status)
    const category = `player_stats_${outcome}`

    expect(points.splice(0)).toEqual([{ indexes: [category], blobs: [outcome, 'release-1', latency] }])
    expect(totals.splice(0)).toEqual(status === 200 ? [] : [[0, 'release-1', category, 1]])
    expect(ctx.waitUntil).toHaveBeenCalledTimes(status === 200 ? 0 : 1)
    ctx.waitUntil.mockClear()
  }

  try {
    globalThis.fetch = (async () => Response.json({ stats: { nick: 'TestPilot', r: { mission: 1 } } })) as typeof fetch
    expect((await lookup('..')).status).toBe(400)
    expect(points).toHaveLength(0)
    await check(200, 'success')
    globalThis.fetch = (async () => Response.json({
      stats: { nick: 'TestPilot', a: { mission: 0 }, r: { mission: 0 }, s: { mission: 0 } },
    })) as typeof fetch
    await check(200, 'zero_battles')
    globalThis.fetch = (async () => Response.json({ stats: { nick: 'TestPilot', r: { mission: 0 } } })) as typeof fetch
    await check(503, 'unknown_profile')
    globalThis.fetch = (async () => new Response('malformed')) as typeof fetch
    await check(503, 'invalid_response')
    globalThis.fetch = (async () => { throw new Error('provider URL with TestPilot') }) as typeof fetch
    await check(503, 'network_error')
    const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())

    try {
      await check(503, 'provider_timeout')
    } finally {
      timeout.mockRestore()
    }

    for (const [status, outcome, ms, bucket] of [
      [429, 'provider_429', 250, 'lt_1s'], [404, 'provider_unavailable', 1000, 'lt_3s'],
      [502, 'provider_5xx', 3000, 'gte_3s'], [408, 'provider_timeout', 50, 'lt_250ms'],
    ] as const) {
      now.mockReturnValue(1000)
      globalThis.fetch = (async () => {
        now.mockReturnValue(1000 + ms)

        return new Response(null, { status })
      }) as typeof fetch
      await check(status === 429 ? 429 : 503, outcome, bucket)
    }

    allowed = false
    await check(429, 'local_429')
    env.PLAYER_STATS_LIMIT.limit = async () => { throw new Error('192.0.2.12') }
    await check(503, 'limiter_error')
    env.ANALYTICS.writeDataPoint = () => { throw new Error('metrics unavailable') }
    env.PLAYER_STATS_LIMIT.limit = async () => ({ success: true })
    globalThis.fetch = (async () => Response.json({ stats: { nick: 'TestPilot', r: { mission: 3 } } })) as typeof fetch
    expect((await lookup()).status).toBe(200)
  } finally {
    globalThis.fetch = originalFetch
    now.mockRestore()
  }
})

test('squad metrics count validated upgrades without the invite or any room identifiers', async () => {
  // Bun lacks the Worker runtime base class. This request stops at the room fetch boundary.
  mock.module('cloudflare:workers', () => ({ DurableObject: class {} }))
  const { default: worker } = await import('../src/worker/index.ts')
  const { SOCKET_PROTOCOL } = await import('../src/shared/protocol.ts')
  const points: unknown[] = []
  const origin = 'https://example.test'
  const key = createRoomKey()
  let status = 101
  const env = {
    VERSION: { id: 'release-2' },
    ANALYTICS: { writeDataPoint: (point: unknown) => points.push(point) },
    SQUADS: { getByName: () => ({ fetch: async () => {
      if (!status) throw new Error(key)

      return { status }
    } }) },
  }

  // Use a new request each time, as clients must for a WebSocket handshake.
  const upgrade = (invite = key) => worker.fetch(new Request(origin + '/api/squad', {
    headers: { Origin: origin, Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `${SOCKET_PROTOCOL}, room.${invite}` },
  }), env as unknown as Env)

  expect((await upgrade('bad')).status).toBe(400)
  expect(points).toHaveLength(0)
  expect((await upgrade()).status).toBe(101)
  status = 503
  expect((await upgrade()).status).toBe(503)
  status = 0
  await expect(upgrade()).rejects.toThrow(key)
  expect(points).toEqual(['upgraded', 'room_full', 'upgrade_error'].map(outcome => ({
    indexes: [`squad_upgrade_${outcome}`], blobs: [outcome, 'release-2', 'lt_250ms'],
  })))
  env.ANALYTICS.writeDataPoint = () => { throw new Error('metrics unavailable') }
  status = 101
  expect((await upgrade()).status).toBe(101)
})

test('health metrics admit bounded counters only and keep request details out of Analytics Engine', async () => {
  // Load the public router in Bun without instantiating a real Durable Object.
  mock.module('cloudflare:workers', () => ({ DurableObject: class {} }))
  const { default: worker } = await import('../src/worker/index.ts')
  const origin = 'https://example.test'
  const url = origin + '/api/health-metrics'
  const points: unknown[] = []
  const limit = mock(async () => ({ success: true }))
  const env = {
    VERSION: { id: 'release-3' },
    FAILURES: { prepare: () => ({ bind: () => ({}) }), batch: async () => [] },
    ANALYTICS: { writeDataPoint: (point: unknown) => points.push(point) },
    HEALTH_LIMIT: { limit },
  }
  const headers = {
    Origin: origin, 'Content-Type': 'application/json; charset=utf-8', 'CF-Connecting-IP': '192.0.2.45',
    Cookie: 'session=private', 'Sec-WebSocket-Protocol': 'room.secret',
  }
  const valid = JSON.stringify({ stats_attempt: 1, game_live: 1000, squad_joined: 2 })

  // Include sensitive headers so the exact payload assertions cover accidental request enrichment.
  const submit = (body: BodyInit, overrides: Record<string, string> = {}) => worker.fetch(
    new Request(url, { method: 'POST', headers: { ...headers, ...overrides }, body }), env as unknown as Env,
  )

  expect((await worker.fetch(new Request(url), env as unknown as Env)).status).toBe(405)
  expect((await submit(valid, { Origin: 'https://other.test' })).status).toBe(403)
  expect((await submit(valid, { 'Content-Type': 'application/jsonx' })).status).toBe(400)
  expect((await submit(valid, { 'Content-Length': '4097' })).status).toBe(400)
  const oversized = new ReadableStream({
    // This would be valid JSON without the byte limit. Exceed it in a second chunk with no Content-Length.
    start(controller) {
      controller.enqueue(new TextEncoder().encode(valid))
      controller.enqueue(new TextEncoder().encode(' '.repeat(4096)))
      controller.close()
    },
  })

  expect((await submit(oversized)).status).toBe(400)

  for (const body of [
    '', '{', 'null', '[]', '{}', '1', '{"stats_attempt":1,"player":"TestPilot"}', '{"__proto__":1}',
    '{"stats_attempt":1,"stats_unknown":2}', '{"game_live":1,"room":2}', '{"squad_joined":1,"release":1}',
    JSON.stringify(Object.fromEntries(healthMetrics.slice(0, 33).map(key => [key, 1]))),
    ...[0, -1, 1.5, 1001, null, '1', true, [], {}].map(count => JSON.stringify({ stats_attempt: 1, game_live: count })),
  ]) {
    expect((await submit(body)).status).toBe(400)
  }
  expect(limit).not.toHaveBeenCalled()
  expect(points).toHaveLength(0)
  const accepted = await submit(valid)

  expect(accepted.status).toBe(204)
  expect(accepted.headers.get('Cache-Control')).toBe('no-store')
  expect(limit).toHaveBeenCalledWith({ key: '192.0.2.45' })
  expect(points.splice(0)).toEqual([
    { indexes: ['stats_attempt'], blobs: ['stats_attempt', 'release-3'], doubles: [1] },
    { indexes: ['game_live'], blobs: ['game_live', 'release-3'], doubles: [1000] },
    { indexes: ['squad_joined'], blobs: ['squad_joined', 'release-3'], doubles: [2] },
  ])
  const full = Object.fromEntries(healthMetrics.slice(0, 32).map(key => [key, 1]))

  expect((await submit(JSON.stringify(full))).status).toBe(204)
  expect(points.splice(0)).toHaveLength(32)
  limit.mockResolvedValueOnce({ success: false })
  expect((await submit(valid)).status).toBe(429)
  limit.mockRejectedValueOnce(new Error('limiter unavailable'))
  expect((await submit(valid)).status).toBe(503)
  expect(points).toHaveLength(0)
  env.ANALYTICS.writeDataPoint = () => { throw new Error('metrics unavailable') }
  const failed = await submit(valid)

  expect(failed.status).toBe(503)
  expect(await failed.text()).toBe('')
  expect((await worker.fetch(new Request(origin + '/api/health'), env as unknown as Env)).status).toBe(200)
})

test("diagnostics validator and endpoint accept sanitized batches and reject invalid or oversize ones", async () => {
  const session = "123e4567-e89b-42d3-a456-426614174000";
  const good = {
    session, room: "0123456789abcdef", player: "Pilot", secret: "drop-me",
    events: [
      { type: "callout", at: 1700000000000, msg: "Attack Target(Plane)! [D4, alt. 4000 m]", sender: "Scout", channel: "Team", enemy: false, parsed: { player: "Target", aircraft: "Plane", grid: "D4", altitudeM: 4000, reporter: "Scout", secret: "drop-me" }, relayed: false, reason: "no-combat", secret: "drop-me" },
      { type: "room-sighting", at: 1700000000001, player: "Target", aircraft: "Plane", grid: "D4", altitudeM: 4000, reporter: "Scout", secret: "drop-me" },
      { type: "altitude-dropped", at: 1700000000002, reason: "grid", previous: { aircraft: "Plane", grid: "D4", reporter: "Scout", receivedAt: 1000, altitudeM: 4000 }, next: { aircraft: "Plane", grid: "E4", reporter: "Scout", receivedAt: 2000, altitudeM: null, secret: "drop-me" } },
      { type: "status", at: 1700000000003, chat: "live" },
      { type: "status", at: 1700000000004, squad: "joined", combat: true },
      { type: "status", at: 1700000000005, clear: "map-reset" },
    ],
  };
  expect(diagnosticsBatch(good)).toEqual({
    session, room: "0123456789abcdef", player: "Pilot",
    events: [
      { type: "callout", at: 1700000000000, msg: "Attack Target(Plane)! [D4, alt. 4000 m]", sender: "Scout", channel: "Team", enemy: false, parsed: { player: "Target", aircraft: "Plane", grid: "D4", altitudeM: 4000, reporter: "Scout" }, relayed: false, reason: "no-combat" },
      { type: "room-sighting", at: 1700000000001, player: "Target", aircraft: "Plane", grid: "D4", altitudeM: 4000, reporter: "Scout" },
      { type: "altitude-dropped", at: 1700000000002, reason: "grid", previous: { aircraft: "Plane", grid: "D4", reporter: "Scout", receivedAt: 1000, altitudeM: 4000 }, next: { aircraft: "Plane", grid: "E4", reporter: "Scout", receivedAt: 2000, altitudeM: null } },
      { type: "status", at: 1700000000003, chat: "live" },
      { type: "status", at: 1700000000004, squad: "joined", combat: true },
      { type: "status", at: 1700000000005, clear: "map-reset" },
    ],
  });
  expect(diagnosticsBatch({ ...structuredClone(good), room: null })?.room).toBeNull();
  const rejects: Array<(batch: any) => void> = [
    batch => { batch.session = "not-a-uuid"; },
    batch => { batch.session = "a".repeat(32); },
    batch => { batch.room = "a".repeat(32); },
    batch => { batch.room = "0123456789ABCDEF"; },
    batch => { batch.room = "xyz"; },
    batch => { batch.player = "Bad\u0000Pilot"; },
    batch => { batch.player = "x".repeat(33); },
    batch => { batch.events = []; },
    batch => { batch.events[0].type = "mystery"; },
    batch => { batch.events[0].msg = `Attack\u0001Target(Plane)!`; },
    batch => { batch.events[0].sender = "Scout\u007f"; },
    batch => { batch.events[0].msg = "x".repeat(513); },
    batch => { batch.events[0].reason = "whatever"; },
    batch => { delete batch.events[0].reason; },
    batch => { batch.events = Array.from({ length: 101 }, () => ({ type: "status", at: 1, chat: "live" })); },
    batch => { batch.events[3] = { type: "status", at: 1 }; },
    batch => { batch.events[2].reason = "altitude"; },
    batch => { batch.events[1].at = "now"; },
  ];
  for (const mutate of rejects) {
    const batch = structuredClone(good) as any;
    mutate(batch);
    expect(diagnosticsBatch(batch)).toBeNull();
  }

  const logs: string[] = [], limitKeys: string[] = [];
  let limited = false;
  const originalLog = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  const env = { DIAGNOSTICS_LIMIT: { limit: async ({ key }: { key: string }) => { limitKeys.push(key); return { success: !limited }; } } } as any;
  const url = new URL("https://example.test/api/diagnostics");
  const request = (body: unknown, init: { method?: string; origin?: string; contentType?: string } = {}) => new Request(url, {
    method: init.method ?? "POST",
    headers: { Origin: init.origin ?? url.origin, "Content-Type": init.contentType ?? "application/json", "CF-Connecting-IP": "203.0.113.9" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  try {
    expect((await diagnostics(request(good, { method: "GET" }), env, url)).status).toBe(405);
    expect((await diagnostics(request(good, { origin: "https://other.test" }), env, url)).status).toBe(403);
    expect((await diagnostics(request(good, { contentType: "text/plain" }), env, url)).status).toBe(400);
    expect((await diagnostics(request("x".repeat(32_769)), env, url)).status).toBe(400);
    expect((await diagnostics(request({ ...good, session: "bad" }), env, url)).status).toBe(400);
    expect((await diagnostics(request(good), env, url)).status).toBe(204);
    expect(limitKeys).toEqual(["203.0.113.9"]);
    expect(logs).toHaveLength(good.events.length);
    expect(logs.map(line => JSON.parse(line))).toEqual(diagnosticsBatch(good)!.events.map(event => ({ diagnostic: "sighting", session, room: "0123456789abcdef", player: "Pilot", ...event })));
    expect(logs.join("\n")).not.toContain("203.0.113.9");
    expect(logs.join("\n")).not.toContain("drop-me");
    limited = true;
    expect((await diagnostics(request(good), env, url)).status).toBe(429);
    expect(logs).toHaveLength(good.events.length);
  } finally { console.log = originalLog; }
});

test("sighting diagnostics stay opt-in, hash the room, bound the buffer, and drop failed sends", async () => {
  const originalFetch = globalThis.fetch, originalInterval = globalThis.setInterval, originalDigest = crypto.subtle.digest.bind(crypto.subtle);
  const bodies: string[] = [];
  let tick: () => void = () => {};
  const yieldFlush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  globalThis.setInterval = ((fn: TimerHandler) => { tick = fn as () => void; return 0 as unknown as ReturnType<typeof setInterval>; }) as typeof setInterval;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const callout = (msg: string) => ({ type: "callout" as const, msg, sender: null, channel: null, enemy: false, parsed: null, relayed: false, reason: "not-parsed" });
  const key = "ab".repeat(16);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const room = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 16);
  try {
    const diag = sightingDiagnostics();
    diag.setPlayer("Pilot");
    diag.record(callout("off")); tick(); await yieldFlush();
    expect(bodies).toEqual([]);
    diag.setEnabled(true);
    diag.setRoom(key);
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    await yieldFlush();
    diag.record(callout("hashed")); tick(); await yieldFlush();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain(key);
    expect(JSON.parse(bodies[0]!)).toMatchObject({ player: "Pilot", room, events: [{ type: "callout", msg: "hashed", relayed: false, reason: "not-parsed" }] });
    expect(JSON.parse(bodies[0]!).session).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(room).not.toBe(key.slice(0, 16));

    diag.record(callout("discard-me"));
    diag.setEnabled(false); diag.setEnabled(true); tick(); await yieldFlush();
    expect(bodies).toHaveLength(1);
    for (let i = 1; i <= 101; i++) diag.record(callout(String(i)));
    tick(); await yieldFlush();
    expect(JSON.parse(bodies[1]!).events.map((event: { msg: string }) => event.msg)).toEqual(Array.from({ length: 100 }, (_, i) => String(i + 2)));

    globalThis.fetch = (async () => { throw new Error("offline"); }) as typeof fetch;
    diag.record(callout("dropped")); tick(); await yieldFlush();
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    tick(); await yieldFlush();
    expect(bodies.join("\n")).not.toContain("dropped");

    crypto.subtle.digest = () => Promise.reject(new Error("digest unavailable")) as Promise<ArrayBuffer>;
    diag.setRoom("cd".repeat(16));
    await yieldFlush();
    diag.record(callout("no-hash")); tick(); await yieldFlush();
    expect(JSON.parse(bodies.at(-1)!).room).toBeNull();
    expect(bodies.at(-1)).not.toContain("cd".repeat(16));
  } finally {
    crypto.subtle.digest = originalDigest;
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalInterval;
  }
});

test("diagnostics escaping makes invisible raw game text visible, truncates after escaping, and passes validation", async () => {
  expect(escapeInvisible("a b\u00A0c")).toBe("a b\\u{00A0}c");
  expect(escapeInvisible("x\u202Fy\u200Bz\u0001")).toBe("x\\u{202F}y\\u{200B}z\\u{0001}");
  const originalFetch = globalThis.fetch, originalInterval = globalThis.setInterval;
  const bodies: string[] = [];
  let tick: () => void = () => {};
  const yieldFlush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  globalThis.setInterval = ((fn: TimerHandler) => { tick = fn as () => void; return 0 as unknown as ReturnType<typeof setInterval>; }) as typeof setInterval;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  try {
    const diag = sightingDiagnostics();
    diag.setPlayer("Pilot"); diag.setEnabled(true);
    diag.record({ type: "callout", msg: "Attack Target(Plane)! [D4, alt.\u00A04\u202F200\u200Bm\u0001]", sender: "Scout\u00A0One", channel: "Team", enemy: false, parsed: { player: "Tar\u00A0get", aircraft: "Pla\u200Bne", grid: "D4", altitudeM: 4200, reporter: "Scout\u00A0One" }, relayed: true });
    diag.record({ type: "room-sighting", player: "Tar\u00A0get", aircraft: "Pla\u200Bne", grid: "D4", altitudeM: 4200, reporter: "Scout\u202F" });
    diag.record({ type: "callout", msg: `${"x".repeat(509)}\u00A0yyyy`, sender: `${"s".repeat(127)}\u00A0zz`, channel: null, enemy: false, parsed: null, relayed: false, reason: "not-parsed" });
    diag.record({ type: "callout", msg: `${"x".repeat(511)}\u{1F600}`, sender: null, channel: null, enemy: false, parsed: null, relayed: false, reason: "not-parsed" });
    tick(); await yieldFlush();
    expect(bodies).toHaveLength(1);
    const body = JSON.parse(bodies[0]!);
    const [callout, roomSighting, long, clipped] = body.events;
    expect(callout.msg).toBe("Attack Target(Plane)! [D4, alt.\\u{00A0}4\\u{202F}200\\u{200B}m\\u{0001}]");
    expect(callout.sender).toBe("Scout\\u{00A0}One");
    // Parsed names are escaped too (a \p{C} there must not 400 the whole batch); the format-validated grid is left alone.
    expect(callout.parsed.player).toBe("Tar\\u{00A0}get");
    expect(callout.parsed.aircraft).toBe("Pla\\u{200B}ne");
    expect(callout.parsed.reporter).toBe("Scout\\u{00A0}One");
    expect(callout.parsed.grid).toBe("D4");
    expect(roomSighting.player).toBe("Tar\\u{00A0}get");
    expect(roomSighting.aircraft).toBe("Pla\\u{200B}ne");
    expect(roomSighting.reporter).toBe("Scout\\u{202F}");
    // Truncation happens after escaping, so the endpoint bounds still hold.
    expect(long.msg).toHaveLength(512);
    expect(long.sender).toHaveLength(128);
    // A trailing surrogate pair must not be split into a control character the worker would reject.
    expect(clipped.msg).toBe("x".repeat(511));
    expect(diagnosticsBatch(body)).not.toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalInterval;
  }
});

describe("local HUD kill feed", () => {
  test("credits exact named active and passive killers only", async () => {
    const { killAttacker, killIdentity } = await import("../src/client/hud.ts");
    expect(killAttacker("<color=red>=CLAN= Pilot@live (Spitfire Mk (IX))</color> shot down Target (Bf 109)")).toBe("pilot@live");
    expect(killAttacker("Pilot (Plane) destroyed Target")).toBe("pilot");
    expect(killAttacker("Victim (Plane) shot down by =TAG= Pilot@psn (F-16).")).toBe("pilot@psn");
    expect(killAttacker("Victim (Plane) shot down  by Pilot (F-16)")).toBe("pilot");
    expect(killAttacker("Pilot (Plane) destroyed  Target")).toBe("pilot");
    expect(killAttacker("Pilot (Plane) shot down  by AI")).toBeNull();
    expect(killAttacker("Pilot (Plane) destroyed  by AI")).toBeNull();
    expect(killAttacker("Victim (Tank) has been destroyed by Pilot (Tank)")).toBe("pilot");
    expect(killAttacker("Victim (Plane) destroyed by Pilot (Plane)")).toBe("pilot");
    for (const msg of ["Pilot (Plane) shot down by AI", "Pilot (Plane) set afire Target (Plane)", "Pilot (Plane) assisted Target", "Pilot (Plane) has crashed.", "Pilot (Plane) destroyed Target (teamkill)", "Pilot destroyed Target"]) expect(killAttacker(msg)).toBeNull();
    expect(killIdentity("=TAG= PiLoT@live")).toBe("pilot@live");
    expect(killIdentity("Pilot@live")).not.toBe(killIdentity("Pilot"));
  });
  test("validates response and sorts/deduplicates unsorted IDs", async () => {
    const { hudDamage } = await import("../src/client/hud.ts");
    expect(() => hudDamage([])).toThrow();
    expect(() => hudDamage({ damage: [] })).toThrow();
    expect(hudDamage({ events: [], damage: [
      { id: 4, msg: "Wing (Plane) destroyed Other" },
      { id: 2, msg: "Pilot (Plane) destroyed Target" },
      { id: 4, msg: "Pilot (Plane) destroyed Other" },
      { id: 3, msg: "Pilot (Plane) destroyed Other", enemy: true },
      { id: 5, msg: 2 }, { id: 6, msg: "Pilot (Plane) destroyed Target", sender: "spoof" }, { id: -1, msg: "x" },
    ] })).toEqual([{ id: 2, attacker: "pilot" }, { id: 3, attacker: null }, { id: 4, attacker: "wing" }, { id: 5, attacker: null }, { id: 6, attacker: null }]);
  });
});
