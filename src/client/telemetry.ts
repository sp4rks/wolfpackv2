import type { Telemetry } from '../shared/protocol.ts'
import { aircraftId, reading, record, SAMPLE_LIFETIME_MS } from '../shared/protocol.ts'
import { countHealth } from './health.ts'

export const GAME_ORIGIN = "http://127.0.0.1:8111";
export const POLL_MS = 2_000;

export type FeedUpdate =
  | { status: 'live'; sample: Telemetry; startedAt: number; startedWallAt: number }
  | { status: "waiting" | "denied" | "unreachable"; sample: null };

export function normalizeTelemetry(stateValue: unknown, indicatorsValue: unknown): Telemetry | null {
  const rawState = record(stateValue);
  const rawIndicators = record(indicatorsValue);
  const state = rawState?.valid === true ? rawState : null;
  const indicators = rawIndicators?.valid === true ? rawIndicators : null;

  if (indicators?.army && indicators.army !== "air") return null;
  const iasKph = reading(state?.["IAS, km/h"]);
  const altitudeM = reading(state?.["H, m"]);
  const heading = reading(indicators?.compass) ?? reading(indicators?.compass1);
  const sample: Telemetry = {
    aircraft: aircraftId(indicators?.type),
    iasKph,
    tasKph: reading(state?.["TAS, km/h"]),
    altitudeM,
    climbMps: reading(state?.["Vy, m/s"]),
    headingDeg: heading === null ? null : (heading % 360 + 360) % 360,
    throttlePct: reading(state?.["throttle 1, %"]),
    oilTempC: reading(state?.["oil temp 1, C"]),
    waterTempC: reading(state?.["water temp 1, C"]) ?? reading(indicators?.water_temperature),
    propPitch: reading(state?.["pitch 1, deg"]),
    manifoldPressure: reading(state?.["manifold pressure 1, atm"]),
  };
  return Object.entries(sample).some(([key, value]) => key !== "aircraft" && value !== null)
    ? sample : null;
}

// Keep the validity flags separate from readings so an idle game is not a malformed response.
async function readPair(signal: AbortSignal, fetcher = fetch) {
  const options: RequestInit & { targetAddressSpace: "loopback" } = {
    signal,
    targetAddressSpace: "loopback",
    mode: "cors",
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
  };
  const get = async (path: "/state" | "/indicators"): Promise<unknown> => {
    const response = await fetcher(GAME_ORIGIN + path, options);
    if (!response.ok) throw new Error(`War Thunder responded with HTTP ${response.status}`);
    return response.json();
  };
  const [state, indicators] = await Promise.all([get("/state"), get("/indicators")]);

  return {
    sample: normalizeTelemetry(state, indicators),
    malformed: typeof record(state)?.valid !== 'boolean' || typeof record(indicators)?.valid !== 'boolean',
  }
}

// Read the usable instruments even when just one game endpoint has a valid sample.
export async function readTelemetry(signal: AbortSignal, fetcher = fetch): Promise<Telemetry | null> {
  return (await readPair(signal, fetcher)).sample
}

async function permissionDenied(): Promise<boolean> {
  try {
    const permission = await navigator.permissions.query({ name: "loopback-network" as PermissionName });
    return permission.state === "denied";
  } catch {
    return false;
  }
}

// The dashboard starts polling on page load and aborts it on reconnect.
export function watchTelemetry(onUpdate: (update: FeedUpdate) => void, allowPrompt = true): () => void {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined
  let wasMalformed = false

  // Count one malformed transition per run of invalid responses, independent of the polling rate.
  const poll = async (): Promise<void> => {
    const startedAt = performance.now()
    const startedWallAt = Date.now()
    let update: FeedUpdate
    let delay = POLL_MS
    let malformed = false

    try {
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(allowPrompt ? 30_000 : 3_000)])
      const pair = await readPair(signal)
      const { sample } = pair
      const elapsed = Math.max(performance.now() - startedAt, Date.now() - startedWallAt)

      malformed = pair.malformed
      // Permission prompts can outlast a sample. Read a fresh pair immediately after access is granted.
      if (elapsed >= SAMPLE_LIFETIME_MS) delay = 0
      update = sample && elapsed < SAMPLE_LIFETIME_MS
        ? { status: 'live', sample, startedAt, startedWallAt }
        : { status: 'waiting', sample: null }
    } catch (error) {
      if (stop.signal.aborted) return
      malformed = error instanceof SyntaxError
      const denied = await permissionDenied();
      update = { status: denied ? "denied" : "unreachable", sample: null };
    }
    if (stop.signal.aborted) return;
    if (malformed && !wasMalformed) countHealth('game_malformed')
    wasMalformed = malformed
    allowPrompt = false
    onUpdate(update);
    if (!stop.signal.aborted && update.status !== 'denied') timer = setTimeout(poll, delay)
  };
  void poll();
  return () => {
    stop.abort();
    clearTimeout(timer);
  };
}
