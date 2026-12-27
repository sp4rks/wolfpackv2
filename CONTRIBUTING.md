# Contributing to Wolf Pack

You can run the checks and exercise the dashboard without War Thunder,
Cloudflare credentials, or a real squad invite. Use fixture data for development
and keep real invites, player names, and game data out of test fixtures and logs.

## Run the local checks

Install Bun and a Node.js version supported by [`package.json`](package.json).
The browser tests also need local Chromium: they use `/usr/bin/chromium` by
default, or the executable you set in `CHROMIUM_PATH`.

From the repo root:

```sh
bun install --frozen-lockfile
bun run check
bun run verify:dashboard
```

- `check` generates Worker types, checks both TypeScript projects, and runs the
  unit tests.
- `verify:dashboard` starts a Vite and Worker dev server on a free local port,
  waits for `/api/health`, runs the Playwright browser scenarios, and shuts down
  the server. It ignores an inherited `TEST_ORIGIN` and uses disposable local
  Worker state. Fixtures stand in for the game and external lookups. The suite
  does not contact the live game or production.

To run one browser scenario while iterating:

```sh
bun run verify:dashboard --test-name-pattern 'responsive live layout'
```

The filter is a test-name regex. An empty filter or one that matches nothing
fails. Run the full dashboard suite before integrating dashboard changes.

### Quick WebUI smoke pilot

Against a running loopback dashboard preview, run:

```sh
UI_CHECKS_URL=http://127.0.0.1:5173 bun run ui-checks
```

The command requires Chromium, `uv` with the shared runner's dependencies
already cached, and a workflow checkout containing the runner. Set
`WORKFLOW_ROOT` if that checkout isn't at `~/projects/workflow`. The pilot
uses fresh browser state and replaces local game responses with an offline
fixture. The 1080 × 1920 viewport covers the portrait panel layout, which is
not enabled at phone width. It reports global and project checks separately.
It does not replace
`verify:dashboard` before merging dashboard changes.

### Run checks for the area you changed

| Change | Local check |
| --- | --- |
| Worker build or configuration | `bun run build` builds locally. `bun run cf deploy --dry-run` also validates the deployment package without uploading or making a deployment API request. |
| Aircraft reference lookup | Run `bun run build`, then `bun run test:reference` to exercise the built Worker against a disposable D1 database. |
| Squad relay | Start the local server on port 5173 as shown below, then run `bun run test:room` in a second terminal. It uses real local Worker and Durable Object sockets. |
| Dashboard test runner | `bun run test:dashboard-runner` checks isolation, failure handling, and cleanup. |

Use the local checks above for routine verification. Deploy to production only
with explicit approval.

## Deploy

Live deployment also requires curl. To authenticate from a fresh checkout, run
`bun install --frozen-lockfile`, then `bun run cf auth login`. For unattended
runs, set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; the token takes
priority over stored login. See [Cloudflare's credential guidance](https://developers.cloudflare.com/cf/ci/#provide-credentials).
The dry run needs no Cloudflare credentials.

```sh
bun run deploy               # install, check, and validate the build without uploading
bun run deploy --dry-run     # same as the default
bun run deploy --live        # publish, then check production health
```

Both modes install frozen dependencies and run `bun run check`. Run the local
integration checks separately. The Cloudflare CLI builds the Worker as part of
deployment. After publishing, the script makes a bounded GET to
<https://wolfpack.sprks.me/api/health> and expects HTTP 200 and
`{"message":"ok"}`. This checks endpoint health; it cannot identify the serving
version. If the smoke test fails, the script reports the failure without
rolling back or redeploying.

## Open the dashboard locally

```sh
bun run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

Open <http://127.0.0.1:5173>. The page immediately tries to read War Thunder on
the same computer. With the game running and browser permission granted, look
for live values under **Instruments**. A plain dev server does not inject
fake game data; use `bun run verify:dashboard` to reproduce gameplay scenarios
without the game.

For a manual squad check, set and save a player name in **Settings**, open
**Squad**, and choose **Create squad**. Copy the local invite and
open it in a second browser profile. Set and save a different name in
**Settings**, open **Join squad**, and select **Join squad**.
Check that both names appear in the squad. The viewer does not need the game,
even though its dashboard will try to read it. Leaving the squad does not stop
game reads. **Reconnect** appears after you join a squad and retries both game
and squad access. It stays available if the connection drops and disappears
when you leave or forget the squad.

To run the browser tests against a dev server you started yourself, run
`TEST_ORIGIN=http://127.0.0.1:5173 bun run test:browser` in a second terminal.
Without `TEST_ORIGIN`, that script expects port 5178; `test:room` expects 5173.
For routine browser checks, prefer the self-contained verifier.

## Find the code

| Area | Start here |
| --- | --- |
| Dashboard, settings, and display units | [`index.html`](index.html), [`dashboard.ts`](src/client/dashboard.ts), [`dashboard.css`](src/client/dashboard.css), [`derived.ts`](src/client/derived.ts) |
| Local game reads and parsing | [`telemetry.ts`](src/client/telemetry.ts) polls and normalizes instruments; [`map.ts`](src/client/map.ts) loads map metadata and aircraft contacts; [`chat.ts`](src/client/chat.ts) reads chat and parses supported English radio calls; [`hud.ts`](src/client/hud.ts) observes local HUD kills. |
| Squad invites, messages, and lifecycle | [`squad.ts`](src/client/squad.ts) manages the browser connection; [`protocol.ts`](src/shared/protocol.ts) defines allowed messages; [`index.ts`](src/worker/index.ts) and [`squad-room.ts`](src/worker/squad-room.ts) route and relay them. |
| Climb-speed references and public stats | Client: [`climb-speed.ts`](src/client/climb-speed.ts), [`player-stats.ts`](src/client/player-stats.ts). Worker: [`index.ts`](src/worker/index.ts), [`aircraft-reference.ts`](src/worker/aircraft-reference.ts), [`player-stats.ts`](src/worker/player-stats.ts). |
| Opt-in sighting diagnostics | Client: [`diagnostics.ts`](src/client/diagnostics.ts), with callout detection and altitude merges in [`chat.ts`](src/client/chat.ts). Worker: [`diagnostics.ts`](src/worker/diagnostics.ts). |
| Worker and bindings | [`cloudflare.config.ts`](cloudflare.config.ts) configures assets, the custom domain, the SQLite-backed squad Durable Object, the reference database, and the lookup rate limiter. |

The flight board follows guide v0.3 in `designs/wolfpack-v2` at
`430926cb89adf2e984367b740c83da95ab82612a`. The guide’s sample flight and
fictional chart are for reference only. The dashboard shows aircraft prints
until the game map loads. [Portrait panel order](src/client/portrait-order.ts)
is saved locally under `wolfpack-v2-portrait-order`, separate from game and
squad preferences. Long Squad and Sightings lists scroll within their panels.
Selecting a sighting reveals its summary and keeps focus on the selected button.
When the map and instruments sit side by side, longer player stats scroll
below the summary to leave room for flight readings.

## Preserve these behaviour and privacy boundaries

### Game data and the browser

- The game connection is read-only and fixed to `127.0.0.1:8111`. It uses
  `/state`, `/indicators`, `/map_info.json`, `/map_obj.json`,
  `/gamechat?lastId=N`, `/hudmsg?lastEvt=0&lastDmg=N`, and `/map.img?gen=N`. It does not request opponent
  endpoints. The map uses an ordinary image element at its native aspect ratio.
  It automatically crops uniformly around the validated aircraft contacts, with
  padding and a 4× zoom limit; an empty or unavailable feed shows the full map.
  Contacts can include AI as the feed cannot consistently identify human players.
  Map labels sit above the plot so they cannot cover aircraft markers.
  The label uses only an explicit optional `map_name` and full-map area
  calculated from valid metre bounds (`map_min` and `map_max`). These metadata
  can be omitted by the game, in which case the label says unavailable rather
  than guessing. It is hidden when the map image or metadata is unavailable.
  Its overlay shows up to 200 recognized aircraft from the current game map
  feed: ownship, friendly (including green non-player aircraft), and enemy.
  Visibility depends on game mode, so the feed may not contain every enemy.
  Markers are anonymous and not joined to radio sightings, tracked, stored, or
  shared with the squad. Object failures clear markers without clearing a
  healthy map; generation changes and stale or invalid data clear them too.
- The browser must allow loopback access, and the game’s JSON must permit
  cross-origin reads. The image does not need CORS. Browser version and policy
  can affect [Local Network Access](https://developer.chrome.com/blog/local-network-access)
  and HTTPS-to-HTTP requests. If denied, allow access in the site settings, then
  reload the page. Do not forward ports or disable browser protections. The fixtures
  do not prove real game compatibility: test the actual game and intended HTTPS
  origin before claiming support.
- Chat stays in browser memory, except for the opt-in sighting diagnostics
  exception below. The game provides no message timestamps:
  buffered messages are undated and do not create sightings. New supported
  English radio calls create local sightings stamped with their arrival time.
  Joined clients relay only parsed player, aircraft, grid, altitude and
  game-reported caller (not authenticated). On welcome, read chat immediately
  after any pending request. Keep calls from that first interval local to the
  dashboard. Relay only calls bracketed by reads in the same joined session.
  After a chat failure, browser freeze or polling gap of 12 seconds or more,
  read from ID zero and skip buffered calls for sightings, lookups and relay.
  The room broadcasts without storing history (diagnostics go to Worker logs,
  never to room storage). Room-only reports expire after 120 seconds.
  Compatible copies of the same call can supply missing grid and altitude in
  either order within eight seconds of each field’s original observation.
  Bare echoes do not restart that window. Matched details stay with the local
  call after room expiry. Disconnecting discards those details and restores
  the local data. Outgoing sightings always use the original parsed fields.
  Show only the reported grid and altitude, not an inferred position. During
  retries, existing chat and sightings are historical. A known map change or
  invalid map clears local and room reports, cancels pending chat and starts
  a new baseline so the next match can reuse IDs. A chat ID restart clears local
  reports but leaves room reports until expiry, leave, or a known map reset.
  Reconnect clears local reports and switches the room socket. Once per
  explicit join, a welcomed socket closing with code 1006, 1011, 1012, 1013
  or 4000 (clock change) triggers a squad-only retry after one second. Leaving,
  forgetting the room, changing the invite or starting a new connection cancels
  the pending retry.

- The Squad kill count is a bounded, in-memory observation of the HUD `damage`
  lane, never sender chat or a scoreboard. Nonempty sender records are ignored. It counts supported English active and
  passive credited kills with a named attacker and vehicle, matched exactly to
  the joined own name after game colour and `=TAG= ` decoration removal. Game
  platform suffixes remain part of the name. Initial map and reconnect batches
  are baselined, not counted; a retry rebaselines and can miss events. Map
  changes, metadata interruptions (including invalid, unreachable, or stale
  metadata), and reconnect clear the summary. A missing or
  malformed feed is unavailable, not zero. Only the own absolute count or null
  is sent to the room, including counts already observed on the current map
  before joining; raw HUD content is never sent. The room stores counts in
  socket attachments, sums available members and deduplicates matching names by
  maximum. Disconnect and null remove contributions. English strings are informed by War
  Thunder Datamine `menu.csv` NET_UNIT_KILLED_FM/GM and NET_*_KILLED_BY_*
  localization; the [HUD endpoint documentation](https://github.com/lucasvmx/WarThunder-localhost-documentation/blob/master/Hudmsg/Hudmsg.md)
  and [Tailgunner telemetry](https://github.com/TheDR-lul/Tailgunner/blob/main/src-tauri/src/wt_telemetry.rs)
  describe the feed. Actual game and mode compatibility still needs verification.

### Reading sighting diagnostics

- **Send sighting diagnostics** defaults off. When a player turns it on, the
  browser buffers only fresh lines that parse as target callouts or that,
  after game colours are stripped, start with a callout verb or contain
  `alt.` at a word boundary, plus incoming room sightings, altitude drops during merges, and
  small chat/squad/combat/map-clear status events. Nothing is buffered or
  sent while it is off, and turning it off discards buffered events. Other
  chat lines are never included. The room key (a bearer secret) is never
  sent: batches identify the room only by the first 16 hex characters of
  its SHA-256 hash, or `null` when no room has been requested.
- The Worker validates each batch (UUID session, room hash, bounded strings
  without control characters, at most 100 events of the four known types,
  32 KB body limit, rate limited per IP) and logs one JSON line per event to
  Cloudflare Workers Logs. It does not log IPs or headers. Read the logs with
  `cf logs query` or the Cloudflare dashboard, filter for
  `diagnostic: "sighting"`, and correlate clients by the shared `room` hash
  and each page load's `session`. `player` is the local display name.

### Squad sharing and settings

- Start with the usual defaults only when the browser can store preferences.
  A damaged record or storage failure turns off instrument sharing, player
  lookups and diagnostics, with a session-only warning. A small reserved entry
  leaves space for a failed-save flag at quota. Only a successful save clears
  that flag. Never resume a previous opt-in just because space becomes available.

- Squad controls, connection and publishing status, the local squad label, and
  instrument sharing are in the **Squad** popover. Squad preferences
  require **Save squad preferences**; dismissing the popover discards unsaved
  edits. Player name, display units, and public player-stats privacy remain in
  **Settings**.
- **Share flight instruments with squad** defaults on. Publish only allowlisted
  own-aircraft readings while both connections are active. Turning sharing off
  clears the squad’s copy without stopping local instruments or the map. Missing
  or invalid readings are not zero, and a valid game response is not proof of a
  live battle. The UI waits for a fresh update instead of treating an untimed
  welcome snapshot as current.
- The welcome frame supplies the room clock. Use the join round trip to bound
  observation times without comparing pilots’ wall clocks. The sender includes
  `observedAt` on instrument and sighting frames. Transit consumes the 12-second
  freshness budget and counts toward the displayed age. The room still relays
  untimed legacy frames, but current dashboards ignore untimed readings and
  sightings. Membership, explicit clears and kill counts remain independent.
- Sightings and own kill counts are shared automatically while joined, regardless
  of the instrument toggle. Older servers omit the welcome `kills` capability;
  clients do not send combat messages to them.
- Only an absent `room` parameter permits fallback to a saved room. Malformed
  or duplicate room keys block joining. A new invite leaves an active session
  unchanged until the pilot leaves and explicitly joins the new room.
- The server assigns connection identities. Invites are random 128-bit bearer
  secrets: anyone with the link can join and use any display name. The key stays
  in the URL fragment, travels in the WebSocket subprotocol header, and is
  stripped before forwarding to the room. The same-origin check is not identity
  verification. Do not log invite headers or fragments, or use Cloudflare
  real-time tail with real invites. The room caps connections and rate-limits
  broadcasts. Current samples live in WebSocket attachments, not a database or
  server-side history.
- Readings and their short browser histories clear when polling stops, the map
  changes, readings become unavailable, or `SAMPLE_LIFETIME_MS` expires.
  Each aircraft ID change, including losing or regaining an ID, starts all
  traces with the new sample. A missing field breaks only its own trace. Age
  starts when the paired requests begin and includes sleep. The first poll
  allows 30 seconds for permission and immediately replaces expired results
  with a fresh poll. Bearing has no history.
  Climb angle is an indicated-airspeed estimate; the water/engine temperature
  label covers either sensor source. Squad awards and out-of-action status are
  unavailable. Display units and the squad label stay on the device; the label
  is not the room key. The distance preference is saved but unused.

### Aircraft references and public player stats

- Vy is a target **indicated airspeed** in km/h, not a vertical speed. The browser
  requests references for its own aircraft and fresh shared aircraft IDs; a
  remote row clears with its sample. Failed lookups retry after two seconds,
  doubling the delay up to one minute while the aircraft remains active.
  Confirmed missing references stay cached for five minutes.
  Live signed climb rate is a separate
  instrument, shared under the existing instrument setting. The Worker reads the
  `mec_aircraft` table in the existing `wolfpack-reference` D1 database and
  validates all four mapped row identifiers. No production writes or schema
  changes are needed. The mapping is exact, checked against flight-model IDs
  and English names from War-Thunder-Datamine commit
  `79341db6c04e114bce622659fd37dfbcae310559`. An unverified duplicate LaGG row is
  omitted. See the [MEC workbook](https://docs.google.com/spreadsheets/d/1rmN88QSthSclf7kxd6-miXjPFZEGmBQ5xMumqixKC6s/edit#gid=1236982432),
  also recorded in `mec_workbook.source_url`.
- Exact aliases resolve the unit's `fmFile` and require identical effective
  flight-model bytes, with wrapper differences limited to cosmetic keys or
  byte-identical default weapons presets; loadout and upgrades were checked.
  D.521 is distinct from D.520 and has no workbook row. For selected unmapped
  aircraft, estimates come from the pinned [datamine](https://github.com/gszabi99/War-Thunder-Datamine/tree/79341db6c04e114bce622659fd37dfbcae310559):
  sea-level `altSpecs.altSpecs0.optSpeed` from the aircraft's performance file,
  converted from m/s to km/h and rounded (D.521: 60.3268 m/s → 217 km/h).
  Candidates had an economy rank and fighter or interceptor tag, but no jet fighter
  tag. Copied performance files were excluded unless their aircraft also had
  identical same-basename flight-model data. Speeds and climb had to be positive
  and finite, optimum speed below performance maximum, and performance maximum
  no greater than the current shop maximum speed. Workbook mappings take priority;
  the checked-in mappings and estimates do not require a runtime network lookup.
  These estimates have no specified throttle setting, are not separate 100% or
  WEP references, and may not apply at altitude.
- Squad IAS colours compare each reading with **the viewer’s aircraft target**,
  using each row’s throttle to choose between the normal and WEP references.
  Above 100% throttle, use WEP when available and the 100% target otherwise;
  at or below 100%, use the 100% target. They do not show each squadmate’s own
  optimum. Within ±2 km/h is on target and colour saturates at ±15%.
  Comparison text uses the selected speed unit for the target, deviation
  and tolerance. Conversions and rounding never affect the comparison.
  When only an estimate is available, the same estimated sea-level target is
  used regardless of throttle, without attributing it to a throttle setting.
- **Look up public player stats** defaults on. For eligible new locally observed named calls,
  Wolf Pack forwards just the normalized target nickname to ThunderSkill, not
  the chat, reporter, position, squad, or flight instruments. These are apparent
  targets, not confirmed enemies. Turning lookups off stops requests and clears
  results; turning them back on does not look up old sightings. Remote-only room
  sightings never trigger automatic lookups. The provider
  sees the requested nickname and normal connection metadata. The same-origin
  check is not authentication, and the rate limit is per Cloudflare location,
  not global.
- Each tab spaces lookup starts by at least 3.25 seconds and keeps the last
  100 distinct local targets in memory. A click prioritizes an existing eligible
  target. It never adds an old or remote-only call. Compare nicknames
  case-insensitively while preserving the original spelling in the request.
  Retry a transient failure once after a minute. A rate limit pauses the whole
  queue for a minute. After a failed retry, another observation or selection
  after the cooldown can request a further attempt.
- Normalize only exact names: strip a recognized `=TAG= ` prefix, preserve
  supported Unicode, spaces, `@live` or `@psn` suffixes, and `#` followed by digits.
  Do not guess console identities or query numeric privacy IDs, generic
  `Player 1` names, dot segments, or unsafe path characters.
- ThunderSkill’s mode-wide air kills per battle and air K/D are context, not
  current-aircraft performance or percentiles. Battles and deaths can include
  ground play. Below 20 battles, suppress lethality colours. The illustrative
  logarithmic experience scale anchors at 20, 300, and 1,500 battles. Source
  dates carry no timezone claim. Hide invalid calendar dates. A profile with
  no usable rows is unavailable unless all three modes explicitly report zero
  missions. Preserve valid rows and show absent ratios as dashes.
