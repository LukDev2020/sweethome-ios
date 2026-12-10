# API contract: inactivity alerts (P0–P2) + next stop sharing

Date 2026-12-08. iOS and backend are built against this contract at the same time. All fields
are optional on input unless marked; older clients must keep working.

## 1. Heartbeat carries "the person did something" (P1)

`POST /v1/heartbeat` adds optional fields:
```json
{ "lastActiveAt": "ISO-8601", "activitySource": "steps|motion|app|move|checkin" }
```
- Server keeps `user_telemetry/{uid}.lastActiveAt = max(stored, min(sent, now))` plus `activitySource`.
- A check-in (`POST /v1/checkin`) and a location report that moved more than 200 m also count as activity
  (source `checkin` / `move`).
- `realActivityOnly` guardians ignore `checkin` and `app` (see §4), so the server keeps two times:
  `lastActiveAt` (any) and `lastRealActiveAt` (steps | motion | move).

## 2. Repeated offline alerts (P0)

- Today: one push at +30 min per silent period. New: alerts at +30 min, +4 h, +12 h, then every 24 h,
  until a heartbeat arrives or a guardian acknowledges (§3).
- Push `data.type = "device_offline"`, with `protectedId`, `offlineSince` (ISO), `level` (1, 2, 3, 4…),
  `hours`. Copy is localized per guardian (pushCopy). It says the phone may be off, out of battery or
  have no network, and it gives no location.
- Guardian pref key `deviceOffline`: default = that guardian's `checkinOverdue` value (if set), else on.

## 3. Guardian acknowledges ("我来联系" / "已确认平安") (P0)

`POST /v1/guardian/watch/:protectedId/ack`
```json
{ "kind": "offline|inactivity|overdue|late", "action": "contacting|safe" }
```
- The guardian must have an active `guardian_links` relation with the person (otherwise 403 or 404, the
  same as other guardian routes).
- Saves `user_telemetry/{protectedId}.attention = { kind, action, by, byName, at, period }`, where
  `period` is the silent period or episode it belongs to.
- `contacting`: stops escalation (further levels) for this period, and pushes the other guardians
  `data.type = "attention_ack"` ("思雅正在联系妈妈").
- `safe`: ends the episode (treated like fresh activity for alerting), pushes the others.
- Returns the watch status (§5).

## 4. Inactivity settings

**Guardian, per protected person:** `PUT /v1/guardian/watch/:protectedId/settings`
```json
{ "enabled": true, "thresholdHours": 12, "askFirstMinutes": 30, "realActivityOnly": false }
```
- `thresholdHours` ∈ {6, 12, 24, 48}, default 12.
- `askFirstMinutes` ∈ {0, 15, 30, 60}, default 30; 0 = tell the family straight away.
- `realActivityOnly` default false.
- Returned in §5.

**Protected person:** `GET` / `PUT /v1/protected/inactivity-settings`
```json
{ "enabled": true, "sleepStart": "23:00", "sleepEnd": "07:00", "shareActivityDetail": false }
```
- `enabled` false = no inactivity checks for this person. The guardians see "turned off by <name>"; the
  offline alerts still run.
- `shareActivityDetail` false = guardians see only `activeToday` and `longInactive`, never times or
  sources.

**Guardian pref keys:** `PUT /v1/user/notification-preferences` accepts `deviceOffline` and
`inactivity` as well (booleans, both default on).

## 5. Watch status in the guardian's list (P0, grows in P2)

`GET /v1/guardian/protected-persons` adds, per person, `watch`:
```json
{
  "lastHeartbeatAt": "ISO|null",
  "offlineSince": "ISO|null",          // set when silent > 30 min
  "activeToday": true,                 // any activity since local midnight (person's time zone)
  "longInactive": false,               // inactivity episode at L2 or higher
  "lastActiveAt": "ISO|null",          // only when shareActivityDetail
  "activitySource": "steps|…|null",    // only when shareActivityDetail
  "inactivity": { "state": "ok|asking|alerted|escalated|off", "since": "ISO|null" },
  "attention": { "kind": "…", "action": "contacting|safe", "byName": "思雅", "at": "ISO" } ,
  "settings": { "enabled": true, "thresholdHours": 12, "askFirstMinutes": 30, "realActivityOnly": false },
  "activeTrip": { "tripId": "…", "destinationName": "…", "eta": "ISO|null", "startedAt": "ISO",
                  "mode": "walk|bike|drive", "latitude": 0, "longitude": 0 }   // coords only while sharing location
}
```
`attention` may be null.

## 6. Inactivity state machine (P2) — `checkInactivity`, every 15 min

Per protected person with `enabled`, and per guardian setting:
- The threshold clock counts only waking hours: sleep time (in the person's time zone) is skipped.
- Each guardian's own `thresholdHours` and `realActivityOnly` decide when that guardian is due.
- **L1, ask the person:** fires at the *earliest* guardian due time, unless every due guardian has
  `askFirstMinutes = 0`.
  - Push to the person: `data.type = "inactivity_check"`, time-sensitive, category `INACTIVITY_CHECK`
    with action `IM_OK`.
  - `POST /v1/protected/inactivity/ok` (or any fresh activity) → back to ok.
- **L2, tell the family:** fires after that guardian's `askFirstMinutes`.
  - Push `data.type = "inactivity_alert"`, level 2, time-sensitive, category `INACTIVITY_ALERT`
    (actions `CONTACTING`, `SAFE`).
  - The text says "phone online, no activity for N h" vs "phone offline N h".
- **L3, stronger reminder:** 6 h after L2 with nothing new and no `contacting` ack: another push to all
  guardians (level 3) plus a guardian Live Activity push-to-start (if a token is registered, §7).
- **No SMS** (user decision 2026-12-08).
- **Not while:** an SOS is active, a rider is on shift, or `enabled` is false.

## 7. Guardian lock-screen alert (P2)

- `POST /v1/device/live-activity-token { "kind": "guardianAlert", "token": "hex" }` registers the
  push-to-start token.
- Backend sends an APNs `liveactivity` push (event `start`, attributes type `GuardianAlertAttributes`,
  attributes `{ protectedId, protectedName }`, content-state
  `{ kind, level, title, body, since }`) at L2 and L3.
- On ack: an `end` push. If the APNs live-activity path fails, the normal pushes still go out.

## 8. Next stop: trips with a destination, shared (C)

`POST /v1/trip/start` adds optional fields:
```json
{
  "destination": { "name": "…", "address": "…", "latitude": 0, "longitude": 0 },
  "eta": "ISO", "mode": "walk|bike|drive",
  "shareWithGuardians": true, "shareWithCrew": false
}
```
- **`shareWithGuardians`:** push guardians `data.type = "trip_started"` ("秀兰出发去 XX，预计 14:20 到").
  The trip shows in `watch.activeTrip`.
- **Arrival:** `POST /v1/trip/:tripId/arrived` (client geofence, 100 m) → push `trip_arrived`; the trip
  stays recording until ended.
- **Late check (scheduled):** the trip is shared, not arrived, and `now > eta + 20 min` → push
  `trip_late` once.
  - Guardians can ack with kind `late`.
  - Does not fire if the trip has ended or been cancelled.
- **Privacy:** while location sharing is paused or hidden, pushes and `activeTrip` carry the
  destination name only, never coordinates.
- **`shareWithCrew`:** only while on shift. Posts a crew alert of kind `depart` (destination name + ETA)
  that crewmates see in `GET /v1/crew/alerts`.
