# Wolf Pack

Wolf Pack is a second-screen dashboard for War Thunder pilots. See your airspeed,
altitude, climb rate, and other flight instruments in your browser. You can fly
solo or share your readings with friends in a private squad. There’s nothing to
install and no account to create.

## Get flying

1. Get into an aircraft in War Thunder, then [open Wolf Pack](https://wolfpack.sprks.me/)
   in a browser on the same computer.
2. Approve the browser’s **local network access** request to see your own
   instruments. This lets Wolf Pack read flight data from War Thunder on your
   computer. Wolf Pack reads from the game; it doesn’t control it. Look for live
   numbers under **Instruments**.
3. Want to share with friends? Set your **Player name** in **Settings** and save.
   Open **Squad**, select **Create squad**, then **Copy invite**.
   Send the link privately. Friends open it, set and save their player name in
   **Settings**, then open **Join squad** and select **Join squad**.
   Your browser remembers the last squad you joined, so you can reopen **Squad**
   later and select **Join squad** to reconnect. Select **Forget squad** to remove
   that remembered squad. Friends don’t need to run War Thunder or approve game
   access just to watch.

Opening another invite in the same tab keeps you in your current squad.
Select **Leave squad**, then **Join squad** to accept the new invite. A broken
invite blocks joining. Open the complete link or remove the invite from the
address to use your remembered squad.

If your instruments don’t show up, check that the game is running and that your
browser allows local network access for Wolf Pack. Select **Reconnect** if you’ve
joined a squad, or reload the page if you haven’t. If a joined squad loses its
connection unexpectedly, Wolf Pack retries once after a second for temporary
network or server failures. Select **Rejoin squad** if it stays disconnected.
Rejoining leaves the game feed running and skips any calls missed while offline.

## Arrange your flight board

When the map is unavailable, Wolf Pack shows aircraft prints. Use the controls
below the print to pause rotation or browse the aircraft. In **Settings → Skin**,
Default rotates all twelve prints. Each national skin rotates only its three
aircraft. Skin changes apply immediately and are saved in this browser. If you prefer reduced
motion in your system settings, rotation starts paused. The live map replaces
the print as soon as it loads.

On tall portrait screens wider than 700 pixels, the controls move to the top.
Drag a panel’s six-dot grip to the gold line, tap the grip to choose **Move up**
or **Move down**, or focus it and press ↑ or ↓. Press Escape to cancel a drag.
Your browser remembers this order for portrait mode. Landscape and phone
layouts keep their usual order.

## What gets shared?

Your flight instruments are shared by default when you’re connected to both the
game and a squad. To keep them to yourself, open **Squad**, turn
off **Share flight instruments with squad**, and select **Save squad preferences**.

Shared readings and radio calls include an observation time. Wolf Pack skips
updates that arrive at least 12 seconds late or have no usable time. If one
pilot’s readings are missing after an update, have everyone reload and rejoin.

While joined, supported fresh friendly radio calls automatically share the
parsed target, aircraft, grid, altitude and game-reported caller. Caller names
are not authenticated. Squad-only sightings expire after two minutes. When your
game and a squadmate report the same call within eight seconds, the dashboard
keeps the missing grid or altitude with your local sighting until you leave the
squad or the sighting changes. Calls that may predate joining or switching
squads stay off the squad feed. After a map change, a chat outage or a long
pause, Wolf Pack skips buffered calls because the game gives no time for them.
The instrument toggle does not control this sharing.
Raw chat and HUD messages, map and anonymous aircraft positions stay local, except for the optional sighting diagnostics below.

Each member also automatically shares their own observed kill count, not raw HUD
data. The room sums current members, counting duplicate pilot names once by
their highest count. It is not a scoreboard. A count already observed since
connecting to the current map is shared on joining; buffered history,
unsupported messages and events missed during retries are excluded. Map
metadata interruptions can reset a count. A dash means no member has an
available HUD feed. This has not been validated against a live game.
Live climb rates are shared with instruments. Vy 100% and WEP are best-climb
airspeed references looked up for each visible shared aircraft, not climb rates.
Where assigned references are unavailable, a labelled sea-level estimate may
appear instead; it has no specified throttle setting and may not apply at
altitude. IAS colours compare against the viewer's own aircraft.
The map shows current aircraft returned by the game, including friendly and
enemy markers; visibility depends on game mode, so not every enemy is shown.
Markers have no names and are not linked to sightings. Sightings come from some
in-game radio calls; they aren’t live player markers. By default, Wolf Pack sends locally observed target
names from those calls to ThunderSkill for public stats. You can turn off
**Look up public player stats** in **Settings**. Select a target in **Sightings**
to move its eligible lookup ahead of the queue. Squad-only reports and calls
received while lookup was off stay out of the queue.

Turning off instrument sharing, player lookups or diagnostics stops that activity
in all open Wolf Pack tabs in the same browser profile.

If Wolf Pack can’t read or save your preferences, a warning appears and
instrument sharing, player lookups and diagnostics turn off. Your local readings
still work. Allow browser storage or free up space, then save your choices again.

The server automatically counts valid public stats lookups and squad WebSocket
upgrade attempts. Cloudflare Analytics Engine keeps each timestamped operation,
outcome, Worker version and response time range for three months. These metrics
exclude names, IP addresses, invite keys, room and session IDs, chat, URLs,
positions and raw error messages. They require no extra browser requests.
Automatic request logs and tracing are disabled.

**Share anonymous diagnostics** is off by default in **Settings**. When enabled,
Wolf Pack counts lookup decisions, queue delays, results, game feed and map
state changes, squad joins, interruptions and observation age ranges. Observation
age includes the time before a squadmate sent the reading. The timing ranges
show an upper bound on age.

The browser sends only fixed counters, grouped in memory for up to 30 seconds
or until the batch fills. Cloudflare Analytics Engine keeps the counts with
their receipt time and Worker version for three months. No player, room or
session identifiers, chat, locations, raw readings or invite keys are included.
Failed batches are dropped. Turning this off discards pending counts and stops
sending across open tabs. This setting is independent of sighting diagnostics.

For rare failures, Wolf Pack also adds unsampled counts to a separate D1
database. Only the UTC hour, Worker version, fixed failure category and total
are stored. Client failures use the same anonymous diagnostics opt-in. An
hourly task removes buckets after 14 days, even during quiet periods. Cloudflare
may retain older versions in D1 recovery history. Dropped reports or failed
writes can leave gaps.

**Send sighting diagnostics** is off by default in **Settings**. Turning it on
sends only target callout lines, their game sender, parse results and squad
relay events to the Wolf Pack server logs (Cloudflare Workers Logs, kept for
Cloudflare's log-retention period) to help debug missing callouts or altitude.
The squad invite itself is never sent; the room is identified only by a
one-way hash. Turning diagnostics off stops sending and discards anything
buffered.

[Contributing to Wolf Pack](CONTRIBUTING.md)

### Checking rare failures

The `FAILURES` binding uses `wolfpack-failures` and the [failure schema](scripts/failures.sql).
Analytics Engine indexes each client counter by its name and each Worker outcome
by operation and outcome joined with an underscore. To check unsampled totals
by release for a specific category, run this query in the failures database.

```sql
SELECT datetime(hour_utc, 'unixepoch') AS hour, version, count
FROM failures
WHERE category = 'player_stats_provider_timeout'
ORDER BY hour_utc DESC, version;
```
