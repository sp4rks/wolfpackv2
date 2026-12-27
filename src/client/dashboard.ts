import { recognizeMap } from './map-recognition.ts'
import { setupPortraitOrder } from './portrait-order.ts'
import { statsLookup, statColour, experienceColour } from "./player-stats.ts";
import { climbSpeedLookup, iasComparison } from "./climb-speed.ts";
import { createRoomKey, displayName, isRoomKey, SAMPLE_LIFETIME_MS } from "../shared/protocol.ts";
import type { Member, ServerMessage, Telemetry } from "../shared/protocol.ts";
import { connectSquad, inviteKey, inviteUrl } from "./squad.ts";
import type { FeedUpdate } from './telemetry.ts'
import { countHealth, setHealthEnabled } from './health.ts'
import { GAME_ORIGIN, watchTelemetry } from './telemetry.ts'
import { killIdentity, watchHud } from "./hud.ts";
import { contactCrop, watchMap } from "./map.ts";
import type { Contact } from "./map.ts";
import { altitudeConflict, altitudeDropTracker, isCalloutMessage, mergeSighting, parseSighting, watchChat } from "./chat.ts";
import type { Sighting } from "./chat.ts";
import { sightingDiagnostics } from "./diagnostics.ts";
import { addHistory, altitude, bearing, choices, climb, climbAngle, climbUnit, defaults, emptyHistories, preferences, speed, speedUnit, temperature, tempUnit } from "./derived.ts";
import type { HistoryKey, Preferences, Skin } from "./derived.ts";

const $ = <T extends Element = HTMLElement>(selector: string): T => {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`Missing element ${selector}`);
  return el;
};
const text = (selector: string, value: string) => { const el = $(selector); if (el.textContent !== value) el.textContent = value; };
const visible = (selector: string, show: boolean) => { $<HTMLElement>(selector).hidden = !show; };
const escape = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const storageKey = "wolfpack-v2-preferences";
const storageStateKey = storageKey + '-state'
const storageReserveKey = storageKey + '-reserve'
const sharingOff = { playerStats: false, shareInstruments: false, diagnostics: false, health: false }
const sharingKeys = Object.keys(sharingOff) as (keyof typeof sharingOff)[]
let sessionOnly = false
let unsaved: Partial<Preferences> = {}

// An absent record is a first visit. A broken record is never consent to share.
function parsePrefs(value: string | null): Preferences | null {
  if (value === null) return { ...defaults }
  try {
    const data = JSON.parse(value)

    if (!data || typeof data !== 'object' || Array.isArray(data)) return null
    const parsed = preferences(data)
    const fields = (Object.keys(defaults) as (keyof Preferences)[]).filter(key => Object.hasOwn(data, key))

    if (!fields.length || fields.some(key => data[key] !== parsed[key])) return null

    return parsed
  } catch { return null }
}

// A modal makes the board inert, so expose the same warning inside Settings too.
function showStorageWarning(show: boolean): void {
  sessionOnly = show

  for (const hint of document.querySelectorAll<HTMLElement>('[data-persistent]')) hint.hidden = show

  for (const warning of document.querySelectorAll<HTMLElement>('.storage-warning')) {
    warning.hidden = !show
    warning.textContent = show
      ? 'Preferences apply to this session only. Player lookups, instrument sharing and diagnostics are off. ' +
        'Check browser storage and save again.'
      : ''
  }
}

// Release the slightly larger reservation so a full origin can still flag a stale opt-in
// for other tabs and future visits. A blocked origin may still allow same-tab recovery.
function markUnsaved(): void {
  try {
    localStorage.removeItem(storageReserveKey)
    localStorage.setItem(storageStateKey, 'no')
  } catch {
    try { sessionStorage.setItem(storageStateKey, 'no') } catch { /* Both stores are blocked. */ }
  }
}

// Test actual write capacity before using saved permissions, including default-on first visits.
function loadPrefs(): Preferences {
  let saved: Preferences | null = null

  try {
    saved = parsePrefs(localStorage.getItem(storageKey))
    if (saved && localStorage.getItem(storageStateKey) !== 'no' && sessionStorage.getItem(storageStateKey) !== 'no') {
      // The probe never writes the failure flag, even if another tab opts out during startup.
      localStorage.setItem(storageReserveKey, ' '.repeat(JSON.stringify(saved).length))
      localStorage.setItem(storageReserveKey, 'ok')

      return saved
    }
  } catch { markUnsaved() }
  showStorageWarning(true)

  return { ...(saved ?? defaults), ...sharingOff }
}

let prefs = loadPrefs()

// Apply changes locally now. Serialize the read/merge/write so concurrent saves in other tabs
// cannot replace a newer opt-out with the unchanged settings of an older form.
async function savePrefs(candidate: Partial<Preferences>): Promise<void> {
  const next = preferences({ ...prefs, ...candidate })
  const fields = (Object.keys(candidate) as (keyof Preferences)[]).filter(key => next[key] !== prefs[key])
  const grants = sharingKeys.filter(key => next[key] && !prefs[key])

  // Revocations take effect immediately. New permission only takes effect after a successful write.
  prefs = { ...next }

  for (const key of grants) prefs[key] = false

  // Read inside the lock, preserving settings that belong to other tabs or drafts.
  const write = () => {
    const changes = Object.fromEntries(fields.map(key => [key, next[key]]))

    for (const key of grants) changes[key] = privacyFields[key].checked
    try {
      const latest = parsePrefs(localStorage.getItem(storageKey))
      // Both stores can reject the failure flag. Keep the tab's opt-out through its first successful save.
      const recovering = sessionOnly || !latest || localStorage.getItem(storageStateKey) === 'no' ||
        sessionStorage.getItem(storageStateKey) === 'no'
      const record = { ...(latest ?? defaults), ...(recovering && sharingOff), ...unsaved, ...changes }

      localStorage.setItem(storageReserveKey, 'ok')
      localStorage.setItem(storageKey, JSON.stringify(record))
      if (recovering) {
        localStorage.removeItem(storageStateKey)
        sessionStorage.removeItem(storageStateKey)
      }
    } catch {
      unsaved = { ...unsaved, ...changes }

      for (const key of sharingKeys) delete unsaved[key]
      markUnsaved()
      stopSharing()

      return
    }
    unsaved = {}
    showStorageWarning(false)

    for (const key of grants) prefs[key] = changes[key] === true
    if (grants.length) {
      applyPrivacy()
      if (grants.includes('shareInstruments')) syncPublishing()
      updateSelection()
    }
  }

  try {
    if (navigator.locks) await navigator.locks.request(storageKey, write)
    else write()
  } catch { write() }
}
const squadStorageKey = "wolfpack-v2-squad";
// Remember only the last joined squad for an explicit rejoin. Storage is
// optional, and a saved value counts only when it is a well-formed room key.
function loadSavedRoom(): string | null { try { const key = localStorage.getItem(squadStorageKey); return isRoomKey(key) ? key : null; } catch { return null; } }
let savedRoom = loadSavedRoom();
function saveSavedRoom(key: string): void { savedRoom = key; try { localStorage.setItem(squadStorageKey, key); } catch { /* storage is optional */ } }
function clearSavedRoom(): void { savedRoom = null; try { localStorage.removeItem(squadStorageKey); } catch { /* storage is optional */ } }
// An invite alone is not a request to join. Keep the requested key through
// failures, but clear it on explicit leave.
let requestedRoom: string | null = null;
let squad: ReturnType<typeof connectSquad> | undefined;
let generation = 0;
let stopFeed: (() => void) | undefined;
let stopMap: (() => void) | undefined;
let chat: ReturnType<typeof watchChat> | undefined
let stopHud: (() => void) | undefined;
let hudAvailable = false;
let hudCounts: ReadonlyMap<string, number> = new Map();
let chatStatus: "disconnected" | "connecting" | "live" | "retrying" = "disconnected";
const liveReports = new Map<string, Sighting>();
const localReports = new Map<string, Sighting>();
const roomReports = new Map<string, Sighting>();
// Keep a matched copy for the lifetime of that local call. Discard room details on leave without changing raw chat.
let enrichedLocals = new WeakMap<Sighting, Sighting>()
let roomKills: number | null | undefined;
let combatAdvertised: boolean | null = null;
let selectedKey: string | null = null;
// An explicitly invalid map is a boundary. Absent metadata alone is not.
let knownMap: number | 'invalid' | null = null
let mapAt = 0;
let mapGeneration: number | null = null;
let suppliedMapName: string | null = null
let recognizedMapName: string | null = null
let contacts: Contact[] | null = null;
let contactsAt = 0;
let contactsStatus: "waiting" | "unavailable" | "ready" = "waiting";
let own: Telemetry | null = null;
let ownAt = 0
let ownWallAt = 0
let published = false;
let selfId: string | undefined;
let histories = emptyHistories();
const members = new Map<string, { member: Member; seenAt: number; wallAt: number }>()
const enter = $<HTMLButtonElement>("#enter");
const leave = $<HTMLButtonElement>("#leave");
const forget = $<HTMLButtonElement>("#forget");
const invite = $<HTMLAnchorElement>("#invite");
const profiles = statsLookup(() => updateSelection());
const lookup = climbSpeedLookup(() => { renderInstruments(); renderSquad(); });
const diagnostics = sightingDiagnostics();
const altitudeDrops = altitudeDropTracker();
diagnostics.setEnabled(prefs.diagnostics); diagnostics.setPlayer(prefs.player);
setHealthEnabled(prefs.health)
function arrow(heading: number | null | undefined): string {
  if (heading == null || !Number.isFinite(heading)) return "";
  const angle = (heading % 360 + 360) % 360;
  return `<svg class="bearing-icon" aria-hidden="true" viewBox="0 0 24 24" style="transform:rotate(${angle}deg)"><path d="M12 2 4 21l8-4 8 4z"/></svg>`;
}
function connection(kind: "game" | "squad", state: "connected" | "pending" | "disconnected", detail: string): void {
  const button = $<HTMLButtonElement>(`[data-connection="${kind}"]`);
  const label = `${kind === 'game' ? 'Game' : 'Squad room'} connection · ${detail}`

  if (button.getAttribute("aria-label") === label) return;
  button.dataset.state = state; button.setAttribute("aria-label", label);
  text(`#${kind}-tooltip`, label); text("#connection-announcement", label);
}
document.querySelectorAll<HTMLButtonElement>(".connection-dot").forEach(button => {
  const tip = $<HTMLElement>(`#${button.dataset.connection}-tooltip`);
  const show = (open: boolean) => { tip.hidden = !open; button.setAttribute("aria-expanded", String(open)); };
  button.addEventListener("mouseenter", () => show(true));
  button.addEventListener("mouseleave", () => { if (document.activeElement !== button) show(false); });
  button.addEventListener("focus", () => show(true)); button.addEventListener("blur", () => show(false));
  button.addEventListener("click", () => show(true));
});
const mapImage = $<HTMLImageElement>("#live-map");

const traceNames: Record<string, HistoryKey> = { ias: "iasKph", tas: "tasKph", altitude: "altitudeM", climb: "climbMps", throttle: "throttlePct", coolant: "waterTempC", oil: "oilTempC" };
function renderInstruments(): void {
  syncReferences();
  const reading = own;
  const values: Record<string, string> = {
    ias: speed(reading?.iasKph ?? null, prefs), tas: speed(reading?.tasKph ?? null, prefs), altitude: altitude(reading?.altitudeM ?? null, prefs),
    climb: climb(reading?.climbMps ?? null, prefs), throttle: reading?.throttlePct == null ? "—" : new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(reading.throttlePct),
    coolant: temperature(reading?.waterTempC ?? null, prefs), oil: temperature(reading?.oilTempC ?? null, prefs),
  };
  for (const [key, value] of Object.entries(values)) document.querySelectorAll(`[data-value="${key}"]`).forEach(el => { el.textContent = value; });
  for (const [key, value] of Object.entries({ speed: speedUnit(prefs), altitude: prefs.altitude, climb: climbUnit(prefs), temp: tempUnit(prefs) })) document.querySelectorAll(`[data-unit="${key}"]`).forEach(el => { el.textContent = value; });
  const heading = bearing(reading?.headingDeg ?? null);
  text("#bearing", heading === "—" ? heading : heading.slice(0, 3));
  text("#bearing-direction", heading === "—" ? "" : heading.slice(3));
  $("#own-bearing-arrow").innerHTML = arrow(reading?.headingDeg);
  const ias = $<HTMLElement>('[data-value="ias"]');
  const comparison = iasComparison(reading?.iasKph ?? null, reading?.throttlePct ?? null, lookup.get(own?.aircraft), prefs)
  ias.style.color = comparison?.color ?? "";
  if (comparison) { ias.setAttribute("title", comparison.description); ias.setAttribute("aria-label", `${values.ias} ${speedUnit(prefs)}; ${comparison.description}`); } else { ias.removeAttribute("title"); ias.removeAttribute("aria-label"); }
  const angle = climbAngle(reading?.iasKph ?? null, reading?.climbMps ?? null);
  text("#climb-angle", angle === null ? "" : `· ${angle > 0 ? "+" : ""}${new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(angle)}° (IAS-derived)`);
  for (const [name, key] of Object.entries(traceNames)) {
    const el = $<HTMLElement>(`[data-trace="${name}"]`);
    const values = histories[key];
    if (!reading || values.length < 2) { el.replaceChildren(); el.removeAttribute("role"); el.removeAttribute("aria-label"); continue; }
    const min = Math.min(...values), range = Math.max(...values) - min || 1;
    const points = values.map((v, i) => `${i * 60 / (values.length - 1)},${15 - (v - min) / range * 12}`).join(" ");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 60 18"); svg.setAttribute("aria-hidden", "true");
    const line = document.createElementNS("http://www.w3.org/2000/svg", "polyline"); line.setAttribute("points", points); svg.append(line); el.replaceChildren(svg);
    el.setAttribute("role", "img"); el.setAttribute("aria-label", "Recent readings; cleared when data is unavailable");
  }
}
const localSquadName = () => selfId ? members.get(selfId)?.member.name ?? prefs.player : prefs.player;
const remoteSquad = () => Array.from(members.values(), ({ member }) => member).filter(member => member.id !== selfId);
function syncReferences(): void { lookup.setActive([own?.aircraft, ...remoteSquad().map(member => member.sample?.aircraft)]); }
function renderKillCount(): void {
  const name = killIdentity(localSquadName());
  const kills = roomKills !== undefined ? roomKills : hudAvailable ? (name ? hudCounts.get(name) ?? 0 : 0) : null;
  text("#kill-count", kills !== null ? `${kills} KILL${kills === 1 ? "" : "S"}` : "— KILLS");
  const label = kills !== null ? `Squad: ${kills} observed kill${kills === 1 ? "" : "s"}` : "Squad kills unavailable";
  const badge = $("#kill-count");
  if (badge.getAttribute("aria-label") !== label) badge.setAttribute("aria-label", label);
}
function renderSquad(): void {
  syncReferences();
  const reference = lookup.get(own?.aircraft);
  const player = localSquadName()
  const ownLabel = !selfId && player === defaults.player ? player : `${player} (you)`
  const rows = [{ name: ownLabel, sample: own }, ...remoteSquad()]
  const html = rows.map(({ name, sample: s }) => {
    const comparison = iasComparison(s?.iasKph ?? null, s?.throttlePct ?? null, reference, prefs)
    const iasAttrs = comparison ? ` style="color:${comparison.color}" title="${escape(comparison.description)}"` : "";
    const rowReference = lookup.get(s?.aircraft);
    const target = (value: number | null | undefined) => value == null ? "—" : `${speed(value, prefs)} ${speedUnit(prefs)}`;
    const estimate = rowReference?.normalKph === null && rowReference.wepKph === null ? rowReference.estimatedKph : null;
    const targets = estimate != null
      ? `<td colspan="2" data-label="Vy estimate" title="Estimated sea-level Vy from the aircraft flight model; throttle setting unspecified.">${target(estimate)} (est.)</td>`
      : `<td data-label="Vy 100%">${target(rowReference?.normalKph)}</td><td data-label="Vy WEP">${target(rowReference?.wepKph)}</td>`;
    return `<tr><td>${escape(name)}</td><td data-label="Aircraft">${escape(s?.aircraft ?? "—")}</td>${targets}<td data-label="IAS"><span${iasAttrs}>${speed(s?.iasKph ?? null, prefs)} ${speedUnit(prefs)}${comparison ? `<span class="visually-hidden">. ${escape(comparison.description)}</span>` : ""}</span></td><td data-label="Altitude">${altitude(s?.altitudeM ?? null, prefs)} ${prefs.altitude}</td><td data-label="Bearing"><span class="bearing-value">${bearing(s?.headingDeg ?? null)} ${arrow(s?.headingDeg)}</span></td><td data-label="Climb rate">${climb(s?.climbMps ?? null, prefs)} ${climbUnit(prefs)}</td><td data-label="Throttle">${s?.throttlePct == null ? "—" : `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(s.throttlePct)}%`}</td></tr>`;
  }).join("");
  $("#squad-rows").innerHTML = html;
  renderKillCount();
}
function renderReports(): void {
  const focused = document.activeElement instanceof HTMLButtonElement ? document.activeElement.dataset.target : undefined;
  const rows = [...liveReports.values()].reverse().sort((a, b) => b.receivedAt - a.receivedAt);
  $("#sighting-rows").innerHTML = rows.map(r => `<tr data-target="${escape(r.key)}"><td><button type="button" data-target="${escape(r.key)}"><span>${escape(r.player)}</span></button></td><td data-label="Aircraft">${escape(r.aircraft)}</td><td data-label="Location / alt.">${escape(r.grid ?? "Unknown")} · ${r.altitudeM === null ? "Unknown" : `${altitude(r.altitudeM, prefs)} ${prefs.altitude}`}</td><td data-label="Age" data-age="${r.receivedAt}"></td></tr>`).join("");
  visible("#sighting-empty", rows.length === 0 || chatStatus !== "live");
  text("#sighting-empty", chatStatus === "disconnected" ? "Game chat disconnected."
    : chatStatus === "connecting" ? "Connecting to game chat…"
    : chatStatus === 'retrying' && !rows.length ? 'Waiting for game chat.'
    : chatStatus === 'retrying' ? 'Game chat unavailable, retrying. Previous sightings may be stale.'
    : selfId ? "Waiting for local or squad sightings."
    : "Waiting for a new English named target callout after connection.");
  visible("#selected-report", !!selectedKey && liveReports.has(selectedKey));
  text("#report-count", `${rows.length} REPORT${rows.length === 1 ? "" : "S"}`);
  if (focused) document.querySelectorAll<HTMLButtonElement>('button[data-target]').forEach(button => {
    if (button.dataset.target === focused) button.focus({ preventScroll: true })
  })
  updateSelection();
  if (!selectedKey) updateAges();
}
function updateSelection(): void {
  const r = selectedKey ? liveReports.get(selectedKey) : undefined;
  visible("#selected-report", !!r);
  if (!r) return;
  text("#selected-aircraft", r.aircraft); text("#selected-grid", r.grid ?? "Grid unknown"); text("#selected-player", r.player);
  text("#selected-altitude", r.altitudeM === null ? "Altitude unknown" : `${altitude(r.altitudeM, prefs)} ${prefs.altitude}`);
  text("#selected-reporter", ` · Reported by ${r.reporter ?? "unknown"}`);
  document.querySelectorAll<HTMLElement>("[data-target]").forEach(el => {
    const active = el.dataset.target === selectedKey;
    if (el.tagName === "BUTTON") el.setAttribute("aria-pressed", String(active));
    if (el.tagName === "TR") el.classList.toggle("selected", active);
  });
  const container = $("#selected-stats");
  const profile = prefs.playerStats ? profiles.get(r.player) : undefined;
  if (!prefs.playerStats) container.innerHTML = "<p>Public player lookup is off.</p>";
  else if (profile === "pending") container.innerHTML = "<p>Looking up public ThunderSkill stats…</p>";
  else if (profile === "unavailable") container.innerHTML = "<p>Public ThunderSkill stats unavailable.</p>";
  else if (!profile) container.innerHTML = "<p>No public stats lookup for this target.</p>";
  else if (!profile.modes.length) container.innerHTML = "<p>No reported battles in public ThunderSkill stats.</p>";
  else {
    const metric = (value: number | null, kind: "kills" | "kd", battles: number) => {
      if (value === null) return "—";
      const assessment = statColour(value, kind, battles);
      return `<span${assessment ? ` style="color:${assessment.color}" title="${assessment.label} (heuristic, not a percentile)"` : ""}>${value.toFixed(2)}${assessment ? `<span class="visually-hidden">, ${assessment.label} (heuristic, not a percentile)</span>` : ""}</span>`;
    };
    const battles = (value: number) => {
      const assessment = experienceColour(value)!;
      return `<span style="color:${assessment.color}" title="${assessment.label} experience (heuristic, not a percentile)">${value}<span class="visually-hidden">, ${assessment.label} experience (heuristic, not a percentile)</span></span>`;
    };
    container.innerHTML = `<p>ThunderSkill public stats · ${profile.updated ? `updated ${escape(profile.updated)}` : "update date unavailable"} · apparent target, not verified enemy</p><table><thead><tr><th>Mode</th><th>Air kills/battle</th><th>Air K/D</th><th>Battles</th></tr></thead><tbody>${profile.modes.map(m => `<tr><td>${({ a: "Arcade", r: "Realistic", s: "Simulator" })[m.mode]}</td><td>${metric(m.killsPerBattle, "kills", m.battles)}</td><td>${metric(m.airKd, "kd", m.battles)}</td><td>${battles(m.battles)}</td></tr>`).join("")}</tbody></table><p>Mode-wide battles and deaths may include ground play; not current-vehicle statistics. Under 20 battles: low sample, no lethality colour. Experience colour uses 20 / 300 / 1,500 battles as low / typical / high reference points. Labels are heuristic, not percentiles.</p>`;
  }
  updateAges();
}
function updateAges(): void {
  const age = (at: number) => `${Math.max(0, Math.floor((Date.now() - at) / 1000))} sec ago`;
  document.querySelectorAll<HTMLElement>("[data-age]").forEach(el => { el.textContent = age(Number(el.dataset.age)); });
  const r = selectedKey ? liveReports.get(selectedKey) : undefined;
  if (r) text("#selected-age", age(r.receivedAt));
}
// Reduce a report to the fields needed to explain why its altitude was dropped.
function reportPick(report: Sighting) {
  return { aircraft: report.aircraft, grid: report.grid, reporter: report.reporter, receivedAt: report.receivedAt, altitudeM: report.altitudeM };
}
// Merge a report while recording any altitude lost by that merge, once per distinct pair.
function mergedReport(previous: Sighting | undefined, next: Sighting): Sighting {
  const merged = mergeSighting(previous, next);
  const reason = previous ? altitudeConflict(previous, next) : null;
  if (previous && merged.altitudeM === null && reason && prefs.diagnostics && !altitudeDrops.seen(previous, next, reason)) diagnostics.record({ type: "altitude-dropped", reason, previous: reportPick(previous), next: reportPick(next) });
  return merged;
}
// A local call can arrive before or after its richer room copy. Match at observation time, not at rebuild time.
function rebuildReports(): void {
  liveReports.clear()
  const reports: Sighting[] = []

  for (const local of localReports.values()) {
    const enriched = mergeSighting(roomReports.get(local.key), local)

    if (enriched !== local) enrichedLocals.set(local, enriched)
    reports.push(enrichedLocals.get(local) ?? local)
  }
  reports.push(...roomReports.values())
  reports.sort((a, b) => a.receivedAt - b.receivedAt)

  for (const report of reports) liveReports.set(report.key, mergedReport(liveReports.get(report.key), report))
  if (!selectedKey || !liveReports.has(selectedKey)) selectedKey = [...liveReports.keys()].at(-1) ?? null;
  renderReports();
}
function addReport(store: Map<string, Sighting>, report: Sighting): void {
  const merged = mergedReport(store.get(report.key), report);
  store.delete(report.key); store.set(report.key, merged);
  while (store.size > 100) store.delete(store.keys().next().value!);
}
function clearReports(): void { diagnostics.record({ type: "status", clear: "map-reset" }); altitudeDrops.clear(); profiles.clear(); localReports.clear(); roomReports.clear(); selectedKey = null; rebuildReports(); }
function clearLocalReports(): void { diagnostics.record({ type: "status", clear: "local-reset" }); altitudeDrops.clear(); profiles.clear(); localReports.clear(); selectedKey = null; rebuildReports(); }
// Include time already spent in transit. Some browsers pause performance.now() during system sleep.
function remember(member: Member, ageMs = 0): void {
  members.set(member.id, { member, seenAt: performance.now() - ageMs, wallAt: Date.now() - ageMs })
}

// Merge only the samples and reports whose observation times the current socket could bound.
function roomMessage(message: ServerMessage, ageMs: number): void {
  // Welcome snapshots contain no sample timestamp. Wait for a fresh update
  // instead of presenting a potentially almost-expired snapshot as current.
  if (message.type === "welcome") { members.clear(); selfId = message.selfId; roomKills = message.kills; combatAdvertised = Object.hasOwn(message, "kills"); diagnostics.record({ type: "status", combat: combatAdvertised }); for (const member of message.members) remember({ ...member, sample: null }); renderReports(); }
  else if (message.type === 'member') remember(message.member, ageMs)
  else if (message.type === "left") members.delete(message.id);
  else if (message.type === "kills") { roomKills = message.kills; renderKillCount(); return; }
  else if (message.type === "sighting") {
    const s = message.sighting
    const key = s.player.toLocaleLowerCase()
    const report = { ...s, key, receivedAt: Date.now() - ageMs }
    const previous = roomReports.get(key)

    if (!localReports.has(key)) countHealth('stats_squad_only')
    diagnostics.record({ type: 'room-sighting', ...s })
    // Different pilots can observe calls in a different order from the relay. Preserve the newest call.
    if (previous && previous.receivedAt > report.receivedAt) roomReports.set(key, mergedReport(report, previous))
    else addReport(roomReports, report)
    rebuildReports();
    return;
  }
  renderSquad();
}
function syncKills(): void {
  const identity = selfId ? killIdentity(localSquadName()) : null;
  squad?.kills(hudAvailable && identity ? Math.min(100_000, hudCounts.get(identity) ?? 0) : null);
}
function renderPublishing(): void {
  text("#publish-status", !prefs.shareInstruments
    ? "Instrument sharing is off."
    : own && selfId ? "Sharing your flight instruments with the squad."
    : "Sharing starts when the game and squad are connected.");
}
function syncPublishing(): void {
  const ageMs = Math.max(performance.now() - ownAt, Date.now() - ownWallAt)
  const current = selfId && prefs.shareInstruments && ageMs < SAMPLE_LIFETIME_MS ? own : null

  if (current) { squad?.publish(current, ageMs); published = true }
  else if (published) { squad?.publish(null); published = false; }
  renderPublishing();
}
// Keep the current print in place until the next one is decoded, independently of game polling.
function setupAircraftPrints() {
  const panel = $('#aircraft-prints')
  const frame = $('#aircraft-print')
  const caption = $('#aircraft-name')
  const catalog = [
    { nation: 'usa', name: 'P-51D-30 Mustang', file: 'p-51d-30' },
    { nation: 'great-britain', name: 'Spitfire F Mk IX', file: 'spitfire-f-mk-ix' },
    { nation: 'germany', name: 'Fw 190 A-5', file: 'fw-190-a-5' },
    { nation: 'japan', name: 'A6M2 Zero', file: 'a6m2-zero' },
    { nation: 'usa', name: 'P-38J Lightning', file: 'p-38j' },
    { nation: 'great-britain', name: 'Hurricane Mk I', file: 'hurricane-mk-i' },
    { nation: 'germany', name: 'Me 262 A-1a', file: 'me-262-a-1a' },
    { nation: 'japan', name: 'Ki-43-II Hayabusa', file: 'ki-43-ii' },
    { nation: 'great-britain', name: 'Mosquito FB Mk VI', file: 'mosquito-fb-mk-vi' },
    { nation: 'germany', name: 'Bf 109 F-4', file: 'bf-109-f-4' },
    { nation: 'japan', name: 'N1K2-J Shiden-Kai', file: 'n1k2-j' },
    { nation: 'usa', name: 'F4U-1A Corsair', file: 'f4u-1a' },
  ] satisfies { nation: Exclude<Skin, 'default'>; name: string; file: string }[]
  const openingFiles = { usa: 'p-51d-30', 'great-britain': 'spitfire-f-mk-ix', germany: 'bf-109-f-4', japan: 'a6m2-zero' }
  let prints = catalog
  let skin: Skin | undefined
  const toggle = $('#toggle-rotation')
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  let paused = reducedMotion.matches
  let current = -1
  let requested = 0
  let timer: number | undefined
  let pending: HTMLImageElement | undefined

  // Reset the full interval after a manual choice or a return to the offline view.
  function schedule() {
    clearTimeout(timer)

    if (!paused && !panel.hidden && !document.hidden) {
      timer = window.setTimeout(() => show(1), 12_000)
    }
  }

  // Rapid navigation can finish out of order. Only the latest request may replace the caption and image.
  async function show(step: number) {
    requested = (requested + step + prints.length) % prints.length
    const print = prints[requested]
    const image = new Image()

    pending = image
    image.alt = ''
    image.src = `/aircraft/${print.file}.webp`
    schedule()

    try {
      await image.decode()
    } catch {
      // Leave the previous print visible if an asset cannot be loaded.
      return
    }

    if (pending !== image) return
    current = requested
    frame.replaceChildren(image)
    caption.textContent = print.name
  }

  // Invalidate in-flight navigation when the tab or print panel leaves view.
  function syncVisibility() {
    pending = undefined
    requested = Math.max(current, 0)
    if (current < 0 && !panel.hidden && !document.hidden) void show(0)
    else schedule()
  }

  // An explicit resume is available even when reduced motion is the initial preference.
  function setPaused(value: boolean) {
    paused = value
    toggle.setAttribute('aria-label', paused ? 'Resume rotation' : 'Pause rotation')
    $('#toggle-rotation path').setAttribute('d', paused ? 'M6 4v16l14-8Z' : 'M6 5h4v14H6zm8 0h4v14h-4z')
    caption.setAttribute('aria-live', paused ? 'polite' : 'off')
    if (skin !== undefined) syncVisibility()
  }

  $('#previous-aircraft').addEventListener('click', () => show(-1))
  $('#next-aircraft').addEventListener('click', () => show(1))
  toggle.addEventListener('click', () => setPaused(!paused))
  document.addEventListener('visibilitychange', syncVisibility)
  reducedMotion.addEventListener('change', () => setPaused(reducedMotion.matches))
  function selectSkin(next: Skin) {
    if (skin === next) return
    skin = next
    if (next === 'default') {
      prints = catalog
    } else {
      prints = catalog.filter(print => print.nation === next)
      const openingIndex = prints.findIndex(print => print.file === openingFiles[next])
      prints = [...prints.slice(openingIndex), ...prints.slice(0, openingIndex)]
    }
    // Hide the old nation's print immediately, and ignore pending decodes from it.
    current = -1
    frame.replaceChildren()
    caption.textContent = 'Loading aircraft…'
    syncVisibility()
  }

  return {
    start() { setPaused(paused) },
    selectSkin,
    setVisible(showPrints: boolean) {
      if (panel.hidden === !showPrints) return
      panel.hidden = !showPrints
      syncVisibility()
    },
  }
}

const aircraftPrints = setupAircraftPrints()

// Use the Settings badge for both the dashboard brand and browser icon.
function applySkin(skin: Skin) {
  const root = document.documentElement

  if (skin === 'default') delete root.dataset.skin
  else root.dataset.skin = skin

  const mark = $<HTMLImageElement>('.brand img')
  const favicon = $<HTMLLinkElement>('link[rel=icon]')
  const wings = $<HTMLImageElement>('.skin-wings')
  const emblem = $<HTMLImageElement>(`#settings-skin input[value="${skin}"] + img`).getAttribute('src')!

  mark.src = emblem
  favicon.type = emblem.endsWith('.png') ? 'image/png' : 'image/svg+xml'
  favicon.href = emblem
  wings.hidden = skin === 'default'
  if (skin === 'default') wings.removeAttribute('src')
  else wings.src = `/emblems/${skin}-wings.svg`
  $<SVGSVGElement>('h1 svg').toggleAttribute('hidden', skin !== 'default')
  aircraftPrints.selectSkin(skin)
}

aircraftPrints.start()
applySkin(prefs.skin)

function renderContacts(): void {
  const loaded = !mapImage.hidden;
  const layer = $("#live-contacts");
  const crop = contactCrop(loaded ? contacts : null);
  mapImage.style.transform = `scale(${1 / crop.size}) translate(${-crop.x * 100}%, ${-crop.y * 100}%)`;
  layer.replaceChildren();
  if (loaded && contacts) for (const contact of contacts) {
    const marker = document.createElement("span");
    marker.className = `live-contact ${contact.kind}`;
    marker.style.left = `${(contact.x - crop.x) / crop.size * 100}%`; marker.style.top = `${(contact.y - crop.y) / crop.size * 100}%`;
    layer.append(marker);
  }
  aircraftPrints.setVisible(!loaded)
  visible("#live-map-frame", loaded);
  visible("#map-metadata", loaded);
  $('#contacts-status').classList.toggle('visually-hidden', !loaded || contactsStatus !== 'unavailable')

  if (contactsStatus === 'unavailable' && mapGeneration !== null) {
    text('#contacts-status', 'Aircraft feed unavailable. Retrying…')
  }
  else if (!loaded || contactsStatus !== "ready" || !contacts) text("#contacts-status", "Waiting for the local game map and aircraft feed.");
  else {
    const ownCount = contacts.filter(contact => contact.kind === "own").length;
    const friendlyCount = contacts.filter(contact => contact.kind === "friendly").length;
    const enemyCount = contacts.filter(contact => contact.kind === "enemy").length;
    text("#contacts-status", contacts.length
      ? `Displayed: ${ownCount} ownship · ${friendlyCount} friendly · ${enemyCount} enemy aircraft (limit 200).`
      : "No recognized aircraft in the current game map feed.");
  }
}
function clearContacts(status: "waiting" | "unavailable" = "waiting"): void {
  contacts = null; contactsAt = 0; contactsStatus = status; renderContacts();
}
function clearMap(message: string): void {
  mapAt = 0; mapGeneration = null;
  suppliedMapName = recognizedMapName = null
  text("#map-name", ""); text("#map-area", "");
  mapImage.hidden = true; mapImage.removeAttribute("src");
  clearContacts();
  text("#map-status", message); visible("#map-status", true);
}
type MapHealth = 'game_map_ready' | 'game_map_unknown' | 'game_map_error' | 'game_map_offline' | 'game_map_stale'
let mapHealth: MapHealth | undefined

// Repeated failed downloads and offline polls are one incident until the map state changes.
function observeMap(status: MapHealth): void {
  if (!prefs.health || status === mapHealth) return
  mapHealth = status
  countHealth(status)
}

mapImage.addEventListener("load", () => {
  if (!stopMap || mapGeneration === null || !mapImage.complete || !mapImage.naturalWidth) return
  recognizedMapName = mapImage.crossOrigin === 'anonymous' ? recognizeMap(mapImage) : null
  observeMap(suppliedMapName || recognizedMapName ? 'game_map_ready' : 'game_map_unknown')
  text('#map-name', suppliedMapName ?? recognizedMapName ?? '')
  mapImage.hidden = false; visible("#map-status", false);
  renderContacts();
});
mapImage.addEventListener("error", () => {
  if (!stopMap || mapGeneration === null || !mapImage.hasAttribute('src')) return
  // A game server may allow embedding the image but omit permission to read its pixels.
  if (mapImage.crossOrigin === 'anonymous') {
    mapImage.removeAttribute('crossorigin')

    return
  }
  observeMap('game_map_error')
  mapImage.hidden = true; mapImage.removeAttribute("src");
  text("#map-name", ""); text("#map-area", "");
  clearContacts();
  text("#map-status", "Could not load the local game map. Retrying…"); visible("#map-status", true);
});
function stopKills(): void {
  stopHud?.(); stopHud = undefined; hudAvailable = false; hudCounts = new Map(); syncKills(); renderKillCount();
}
function stopGame(): void {
  stopKills();
  stopFeed?.(); stopFeed = undefined;
  stopMap?.(); stopMap = undefined;
  chat?.stop()
  chat = undefined
  chatStatus = 'disconnected'
  diagnostics.record({ type: 'status', chat: 'disconnected' })
  knownMap = null
  clearLocalReports();
  own = null; ownAt = 0; histories = emptyHistories(); syncPublishing();
  clearMap("Connecting to the local game map…");
  if (selfId && members.has(selfId)) remember({ ...members.get(selfId)!.member, sample: null });
  renderInstruments(); renderSquad();
}
// Invalidate callbacks and remove all room-derived details, including those matched to local calls.
function disconnect(message = "Disconnected from squad."): void {
  enrichedLocals = new WeakMap()
  diagnostics.record({ type: "status", squad: "disconnected" }); diagnostics.setRoom(requestedRoom);
  generation++
  const old = squad

  squad = undefined
  selfId = undefined
  members.clear()
  published = false
  roomKills = undefined
  combatAdvertised = null
  roomReports.clear()
  old?.close()
  rebuildReports()
  connection("squad", "disconnected", "Disconnected");
  enter.disabled = false; leave.disabled = !requestedRoom;
  visible("#invite", false); visible("#copy-invite", false); visible("#forget", !!savedRoom); text("#squad-status", message); renderPublishing(); renderSquad();
}
// An explicitly supplied invite must never fall back to a different requested or remembered room.
function inviteChanged(): boolean {
  const key = inviteKey()

  return requestedRoom !== null && key !== undefined && key !== requestedRoom
}

// Drop the old destination and cancel its socket callbacks before offering a new explicit join.
function leaveSquad(): void {
  requestedRoom = null
  visible('#reconnect', false)
  disconnect()
  updateInviteAction('Disconnected from squad.')
}

// Retry a transient loss once per explicit join. A new connection, leave or forgotten room cancels the pending retry.
function joinRequested(attempt: 'squad_join' | 'squad_rejoin' | 'squad_auto_retry'): void {
  if (!requestedRoom || squad) return
  if (inviteChanged()) return leaveSquad()
  if (!displayName(prefs.player)) { text("#squad-status", "Set a valid player name in Settings first."); return; }
  const key = requestedRoom, token = ++generation;

  countHealth(attempt)
  diagnostics.setRoom(key);
  visible('#forget', false)
  try {
    squad = connectSquad({
      roomKey: key,
      name: prefs.player,
      // A changed invite cancels unfinished joins and retries but never initiates a switch.
      onStatus(status, closeCode) {
        if (token !== generation) return
        if (inviteChanged()) return leaveSquad()
        if (status === 'disconnected') countHealth(selfId ? 'squad_disconnected' : 'squad_join_failed')
        if (status === 'connecting') {
          diagnostics.record({ type: 'status', squad: 'connecting' })
          connection('squad', 'pending', 'Connecting')
          enter.disabled = true
          leave.disabled = false
          text('#squad-status', 'Connecting to squad…')
        } else if (status === 'joined') {
          countHealth('squad_joined')
          diagnostics.record({ type: 'status', squad: 'joined' })
          saveSavedRoom(key)
          connection('squad', 'connected', 'Connected')
          invite.href = inviteUrl(key).href
          visible('#reconnect', true)
          visible('#invite', true)
          visible('#copy-invite', true)
          enter.textContent = 'Rejoin squad'
          text('#squad-status', 'Connected. Share the private invite only with squadmates.')
        } else if (attempt !== 'squad_auto_retry' && selfId && closeCode !== undefined &&
          [1006, 1011, 1012, 1013, 4000].includes(closeCode)) {
          disconnect('Squad disconnected. Retrying in one second…')
          const pending = generation

          setTimeout(() => {
            if (generation === pending && requestedRoom === key) joinRequested('squad_auto_retry')
          }, 1000)
        } else disconnect('Squad disconnected. Select Rejoin squad to retry.')
      },
      // Ignore frames from replaced sockets, including an old welcome.
      onMessage(message, ageMs) {
        if (token !== generation) return
        roomMessage(message, ageMs)
        if (message.type === 'welcome') {
          chat?.joined()
          syncPublishing()
          syncKills()
        }
      },
    })
  } catch {
    countHealth('squad_join_failed')
    disconnect('Could not connect. Check the player name and invite, then retry.')
  }
}
enter.addEventListener("click", () => {
  const key = inviteKey()

  if (squad) return
  if (inviteChanged()) return leaveSquad()
  if (key === null) return updateInviteAction()
  if (!displayName(prefs.player)) { text("#squad-status", "Set a valid player name in Settings first."); return; }
  $("#open-squad span").textContent = "Squad";
  const room = key ?? requestedRoom ?? savedRoom ?? createRoomKey()
  const rejoin = room === requestedRoom || room === savedRoom

  requestedRoom = room
  enter.textContent = "Rejoin squad";
  joinRequested(rejoin ? 'squad_rejoin' : 'squad_join')
});
leave.addEventListener('click', () => {
  if (selfId) countHealth('squad_left')
  leaveSquad()
})
forget.addEventListener("click", () => {
  const forgotten = savedRoom;
  clearSavedRoom(); requestedRoom = null; visible("#reconnect", false); diagnostics.setRoom(null); leave.disabled = true;
  if (forgotten && inviteKey() === forgotten) { const url = new URL(location.href); url.hash = ""; history.replaceState(null, "", `${url.pathname}${url.search}`); }
  updateInviteAction('Saved squad forgotten.')
});
$("#copy-invite").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(invite.href); text("#squad-status", "Invite copied. Share it privately."); }
  catch { text("#squad-status", "Copy unavailable. Use the invite link instead."); }
});
// A map change can restart chat IDs. Cancel old requests before taking a new baseline.
function startChat(): void {
  chat?.stop()
  chatStatus = "connecting"; diagnostics.record({ type: "status", chat: "connecting" }); renderReports();
  chat = watchChat(() => selfId ? generation : undefined, update => {
    const statusChanged = chatStatus !== update.status;
    chatStatus = update.status;
    if (statusChanged) diagnostics.record({ type: "status", chat: update.status });
    if (update.reset) clearLocalReports();
    let reportsChanged = false;
    for (const message of update.fresh) {
      const report = parseSighting(message);
      let relayed = false, reason: string | undefined;
      if (report) {
        reportsChanged = true;
        if (prefs.playerStats) profiles.add(report.player)
        else countHealth('stats_disabled')
        addReport(localReports, report);
        const { player, aircraft, grid, altitudeM, reporter } = report;
        if (!update.relayFresh) reason = "not-relay-fresh";
        else if (!squad) reason = "no-squad";
        else if (squad.sighting({ player, aircraft, grid, altitudeM, reporter })) relayed = true;
        else reason = !selfId ? "not-joined" : combatAdvertised === false ? "no-combat" : "squad-not-sent";
      } else if (isCalloutMessage(message.msg)) reason = "not-parsed";
      if (report || reason === "not-parsed") diagnostics.record({ type: "callout", msg: message.msg, sender: message.sender, channel: message.channel, enemy: message.enemy, parsed: report ? { player: report.player, aircraft: report.aircraft, grid: report.grid, altitudeM: report.altitudeM, reporter: report.reporter } : null, relayed, ...(reason ? { reason } : {}) });
    }
    if (statusChanged || reportsChanged || update.reset) rebuildReports();
  });
}

let gameState: FeedUpdate['status'] | 'stale' | undefined
let interruptionAt: number | undefined

// Measure each feed transition once. Waiting outside a flight is normal, not a connection failure.
function observeGame(status: FeedUpdate['status'] | 'stale'): void {
  if (!prefs.health || gameState === status) return
  gameState = status
  countHealth(`game_${status}`)
  if (status === 'unreachable' || status === 'stale') interruptionAt ??= performance.now()
  if (interruptionAt !== undefined && (status === 'live' || status === 'waiting')) {
    const elapsed = performance.now() - interruptionAt

    countHealth(elapsed < 10_000 ? 'game_recovered_lt_10s'
      : elapsed < 60_000 ? 'game_recovered_lt_60s' : 'game_recovered_gte_60s')
    interruptionAt = undefined
  }
}

// Start the independent local feeds even if no map or squad is available.
function startGame(): void {
  connection("game", "pending", "Connecting");
  text("#feed-status", "Connecting to the local game. Allow loopback access if prompted."); visible("#feed-status", true);
  text("#map-status", "Connecting to the local game map…");
  startChat()
  // Date a reading from its oldest possible value, even if the paired request completed later.
  function updateInstruments(update: FeedUpdate, reset = false): void {
    if (!reset) observeGame(update.status)
    if (update.sample?.aircraft === null && own?.aircraft !== null) countHealth('game_aircraft_missing')
    if (!update.sample || own?.aircraft !== update.sample.aircraft) histories = emptyHistories()
    own = update.sample
    if (own) addHistory(histories, own)
    ownAt = update.status === 'live' ? update.startedAt : 0
    ownWallAt = update.status === 'live' ? update.startedWallAt : 0
    syncPublishing()
    connection("game", update.status === "live" || update.status === "waiting" ? "connected" : "disconnected", update.status === "live" ? "Connected" : update.status === "waiting" ? "Connected; instruments unavailable" : update.status === "denied" ? "Loopback access denied" : "Unreachable; retrying");
    if (selfId && members.has(selfId)) remember({ ...members.get(selfId)!.member, sample: own });
    if (update.status === "denied") {
      stopGame();
      clearMap("Game map unavailable: loopback access denied.");
      text("#feed-status", "Loopback access denied. Allow it in browser site settings, then reload the page.");
    }
    else if (update.status === 'unreachable') {
      text(
        '#feed-status',
        'Start War Thunder and allow local network access in your browser. Wolf Pack is retrying automatically.',
      )
    }
    else if (update.status === "waiting") text("#feed-status", "Game connected; aircraft instruments are unavailable.");
    else text("#feed-status", `Connected to local game instruments · ${update.sample?.aircraft ?? "Aircraft"} · recent history`);
    visible("#feed-status", update.status !== "live");
    renderInstruments(); renderSquad();
  }

  // Neither pending replies nor the last displayed readings belong to the next map.
  function resetMapFeeds(): void {
    stopFeed?.()
    updateInstruments({ status: 'waiting', sample: null }, true)
    stopFeed = watchTelemetry(updateInstruments, false)
    clearReports()
    startChat()
  }

  stopFeed = watchTelemetry(updateInstruments)
  stopMap = watchMap(update => {
    if (update.status !== "ready") {
      if (update.status === 'unreachable') observeMap('game_map_offline')
      else mapHealth = undefined
      if (update.status === 'invalid' && knownMap !== 'invalid') {
        if (knownMap !== null) resetMapFeeds()
        knownMap = 'invalid'
      }
      if (stopHud) stopKills();
      clearMap(update.status === 'waiting' || update.status === 'invalid'
        ? 'Game map unavailable; waiting for a valid map.'
        : 'Game map offline. Retrying…')

      return
    }
    if (knownMap !== update.generation || !stopHud) {
      if (knownMap !== null && knownMap !== update.generation) resetMapFeeds()
      stopKills(); knownMap = update.generation;
      stopHud = watchHud(update => { hudAvailable = update.available; hudCounts = update.counts; syncKills(); renderKillCount(); });
    }
    mapAt = performance.now();
    const { name, areaKm2 } = update.metadata;

    if (mapGeneration === update.generation && !mapImage.hidden) {
      observeMap(name || recognizedMapName ? 'game_map_ready' : 'game_map_unknown')
    }
    suppliedMapName = name
    if (mapGeneration !== update.generation) recognizedMapName = null
    text('#map-name', name ?? recognizedMapName ?? '')
    text("#map-area", areaKm2 === null ? "Area unavailable" : `${new Intl.NumberFormat(undefined, { maximumSignificantDigits: 4, notation: areaKm2 >= 1e9 || areaKm2 < .001 ? "scientific" : "standard" }).format(areaKm2)} km²`);
    if (mapGeneration !== update.generation || !mapImage.hasAttribute("src")) {
      mapGeneration = update.generation; mapImage.hidden = true;
      clearContacts();
      text("#map-status", "Loading local game map…"); visible("#map-status", true);
      mapImage.removeAttribute('src')
      mapImage.crossOrigin = 'anonymous'
      mapImage.src = `${GAME_ORIGIN}/map.img?gen=${update.generation}`;
    }
  }, update => {
    if (mapGeneration !== update.generation || !mapImage.hasAttribute("src")) return;
    contacts = update.status === "ready" ? update.contacts : null;
    contactsAt = contacts ? performance.now() : 0;
    contactsStatus = update.status;
    renderContacts();
  });
}
$("#reconnect").addEventListener("click", () => {
  if (inviteChanged()) return
  stopGame();
  startGame();
  if (requestedRoom) {
    disconnect('Reconnecting to squad…')
    joinRequested('squad_rejoin')
  }
});
document.addEventListener("click", event => {
  const target = (event.target as Element).closest<HTMLButtonElement>("button[data-target]");
  const report = target?.dataset.target && liveReports.get(target.dataset.target)

  if (!report) return
  selectedKey = report.key
  if (prefs.playerStats) profiles.select(report.player)
  updateSelection()
  // Reveal the summary on activation only. Polling and focus restoration must not move the page.
  const details = $('#selected-report')
  const visiblePart = details.offsetHeight <= innerHeight ? details : $('.selected-text')

  visiblePart.scrollIntoView({ block: 'nearest' })
});

const dialog = $<HTMLDialogElement>("#settings-dialog");
const form = $<HTMLFormElement>("#settings-form");
form.noValidate = true; // Validate after selecting the tab containing a bad field.
const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
const skinField = form.elements.namedItem('skin') as RadioNodeList
const saveFields = ["player", ...Object.keys(choices).filter(name => name !== "skin")] as (keyof Preferences)[];

$('#settings-skin').addEventListener('change', () => {
  // Save only the skin; leave the rest of the open form as an unsaved draft.
  void savePrefs({ skin: skinField.value as Skin })
  skinField.value = prefs.skin;
  applySkin(prefs.skin);
});
function section(name: string): void {
  for (const id of ["configuration", "display"]) { visible(`#${id}`, id === name); $(`[data-section="${id}"]`).setAttribute("aria-pressed", String(id === name)); }
}
$("#open-settings").addEventListener("click", () => {
  for (const name of saveFields) field(name).value = String(prefs[name]);
  skinField.value = prefs.skin;
  (field("playerStats") as HTMLInputElement).checked = prefs.playerStats;
  (field("diagnostics") as HTMLInputElement).checked = prefs.diagnostics;
  privacyFields.health.checked = prefs.health
  field("endpoint").value = GAME_ORIGIN; section("configuration"); dialog.showModal();
});
document.querySelectorAll<HTMLButtonElement>("[data-section]").forEach(button => button.addEventListener("click", () => section(button.dataset.section!)));
$("#close-settings").addEventListener("click", () => dialog.close());
$("#cancel-settings").addEventListener("click", () => dialog.close());
form.addEventListener('submit', async event => {
  event.preventDefault();
  const player = field("player");
  player.setCustomValidity(displayName(player.value) ? "" : "Enter a name of up to 32 characters without control characters.");
  if (!player.checkValidity()) { section("configuration"); player.reportValidity(); return; }
  const candidate = Object.fromEntries(saveFields.map(name => [name, field(name).value]));
  const saved = savePrefs({
    ...candidate,
    playerStats: privacyFields.playerStats.checked,
    diagnostics: privacyFields.diagnostics.checked,
    health: privacyFields.health.checked,
  })

  applyPrivacy()
  diagnostics.setPlayer(prefs.player)
  syncPublishing()
  renderInstruments(); renderSquad(); renderReports();
  await saved
  dialog.close()
  if (!sessionOnly && squad && !inviteChanged()) text('#squad-status', 'Preferences saved. Player name changes apply on rejoin.')
});
const squadPopover = $("#squad-popover");
const squadForm = $<HTMLFormElement>("#squad-form");
const squadName = squadForm.elements.namedItem("squad") as HTMLInputElement;
const squadSharing = squadForm.elements.namedItem("shareInstruments") as HTMLInputElement;
const privacyFields = {
  shareInstruments: squadSharing,
  playerStats: field('playerStats') as HTMLInputElement,
  diagnostics: field('diagnostics') as HTMLInputElement,
  health: field('health') as HTMLInputElement,
}

// Forget pending work and cached data when the pilot withdraws permission.
function applyPrivacy(): void {
  setHealthEnabled(prefs.health)
  if (!prefs.health) {
    gameState = undefined
    interruptionAt = undefined
    mapHealth = undefined
  }
  if (!prefs.playerStats) profiles.clear()
  diagnostics.setEnabled(prefs.diagnostics)
  if (!prefs.diagnostics) altitudeDrops.clear()
}

// Keep local readings and display edits, but revoke all optional disclosures.
function stopSharing(): void {
  showStorageWarning(true)
  Object.assign(prefs, sharingOff)

  for (const key of sharingKeys) privacyFields[key].checked = false
  applyPrivacy()
  syncPublishing()
  updateSelection()
}

// Only propagate revocations. A remote opt-in must never start sending data from this tab.
// Reset a stale open checkbox too, without discarding unrelated edits or a fresh opt-in draft.
window.addEventListener('storage', event => {
  if (event.key === storageStateKey && event.newValue === 'no') return stopSharing()
  if (event.key !== storageKey && event.key !== null) return
  const previous = parsePrefs(event.oldValue) ?? defaults
  const saved = parsePrefs(event.newValue)
  let changed = false

  if (!saved || event.newValue === null) return stopSharing()

  for (const key of sharingKeys) {
    if (saved[key] || (!prefs[key] && !previous[key])) continue
    prefs[key] = false
    privacyFields[key].checked = false
    changed = true
  }
  if (!changed) return
  applyPrivacy()
  if (!prefs.shareInstruments) syncPublishing()
  updateSelection()
})
squadName.addEventListener("input", () => squadName.setCustomValidity(""));
squadPopover.addEventListener("beforetoggle", event => {
  if ((event as ToggleEvent).newState === "open") {
    squadName.value = prefs.squad; squadName.setCustomValidity(""); squadSharing.checked = prefs.shareInstruments;
  }
});
squadForm.addEventListener('submit', async event => {
  event.preventDefault();
  squadName.setCustomValidity(displayName(squadName.value) ? "" : "Enter a name of up to 32 characters without control characters.");
  if (!squadName.reportValidity()) return;
  const saved = savePrefs({ squad: squadName.value, shareInstruments: squadSharing.checked })

  syncPublishing()
  await saved
  squadPopover.hidePopover()
});
// Only an absent room parameter may offer the saved squad or create a new one.
function updateInviteAction(message?: string): void {
  const key = inviteKey()
  const join = key !== undefined || !!savedRoom

  enter.disabled = key === null
  enter.textContent = join ? 'Join squad' : 'Create squad'
  $('#open-squad span').textContent = join ? 'Join squad' : 'Squad'
  visible('#forget', !!savedRoom)
  if (key === null) text('#squad-status', 'Invalid squad invite. Open a complete invite or remove it from the address.')
  else if (message) text('#squad-status', message)
  else if (key) text('#squad-status', 'Not connected. Select Join squad to accept this invite.')
  else if (savedRoom) text('#squad-status', 'Saved squad ready. Select Join squad to reconnect.')
  else text('#squad-status', 'Not connected. Set your player name in Settings, then create or join a squad.')
}

updateInviteAction()
window.addEventListener('hashchange', () => {
  if (selfId) {
    const pending = inviteChanged()

    visible('#reconnect', !pending)
    visible('#invite', !pending)
    visible('#copy-invite', !pending)
    text('#squad-status', !pending ? 'Connected. Share the private invite only with squadmates.'
      : inviteKey() === null ? 'Invalid invite. You are still connected to your current squad.'
      : 'Still connected to your current squad. Leave it, then select Join squad to accept the new invite.')
  } else if (inviteChanged()) leaveSquad()
  else if (!requestedRoom) updateInviteAction()
})
setupPortraitOrder($('#main'))
connection("squad", "disconnected", "Disconnected");
renderPublishing(); renderInstruments(); renderSquad(); renderReports();
startGame();
setInterval(() => {
  let changed = false;
  let expired = false;
  for (const [key, report] of roomReports) if (Date.now() - report.receivedAt >= 120_000) { roomReports.delete(key); expired = true; }
  if (expired) rebuildReports();
  for (const { member, seenAt, wallAt } of members.values()) {
    if (member.sample && Math.max(performance.now() - seenAt, Date.now() - wallAt) >= SAMPLE_LIFETIME_MS) {
      if (member.id !== selfId) countHealth('squad_missing_sample')
      member.sample = null
      changed = true
    }
  }
  if (own && Math.max(performance.now() - ownAt, Date.now() - ownWallAt) >= SAMPLE_LIFETIME_MS) {
    observeGame('stale')
    own = null; ownAt = 0; histories = emptyHistories(); syncPublishing();
    connection("game", "pending", "Readings stale; waiting for game");
    text("#feed-status", "Readings are stale; waiting for the local game."); visible("#feed-status", true); renderInstruments(); changed = true;
  }
  if (mapAt && performance.now() - mapAt >= SAMPLE_LIFETIME_MS) {
    observeMap('game_map_stale')
    stopKills()
    clearMap('Game map is stale; waiting for metadata.')
  }
  if (contactsAt && performance.now() - contactsAt >= SAMPLE_LIFETIME_MS) clearContacts("unavailable");
  if (changed) renderSquad();
  updateAges();
}, 1000);
