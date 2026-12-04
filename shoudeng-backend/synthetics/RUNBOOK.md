# RUNBOOK: bots on production

Commands in the order to run them: deploy the guard, provision the bots, run each journey, read the results, remove the bots. Every command runs from `shoudeng-backend/synthetics`.

Design: `.claude/audit-2026-12-04/remote-bots.md`. The safety model in short:

- Bots are accounts whose uid starts with `synthbot-`. They have no phone number, and they link only to other bots.
- The backend guard (WP1, `functions/src/services/synthetic.ts`) handles everything sent to them:
  - Pushes go to `synthetic_inbox/{uid}/items`.
  - SMS and calls are recorded there instead of being placed.
  - Their data is tagged `synthetic: true`, kept out of BigQuery, and purged after 48 h.

## 0. Before the first run (once)

1. **Deploy the guard (WP1) first.** Production must run a Functions build that includes branch `claude/synth-guard` (commit 379e1c0: the guard 4bbd540 plus its review fixes). Until it does, a `synthbot-*` account is treated like any other user. From 379e1c0 on, the backend accepts a Firebase custom-token sign-in only for a `synthbot-*` uid, and a `synthbot-*` uid only from a custom token.
   - This deploy is a production change, so the owner runs it:
     ```
     cd ../functions && npm ci && npm run build
     firebase deploy --only functions --project sweethome-b4e82 --account lucchan2022@gmail.com
     ```
   - You do not need to check WP1 yourself. `provision --apply` does it right after it creates the first bot: that bot's `GET /v1/synthetic/inbox` must answer 200. If it does not, provisioning stops, and that one bot is the only thing created (no phone, no links).
2. **A signer.** Grant `roles/iam.serviceAccountTokenCreator` on the signing service account, as in README "Signing in". Then check it:
   ```
   npm ci && npm run build
   export SYNTH_SIGNER=iam SYNTH_GCLOUD_ACCOUNT=lucchan2022@gmail.com \
          SYNTH_SIGNER_SA=firebase-adminsdk-fbsvc@sweethome-b4e82.iam.gserviceaccount.com \
          SYNTH_GOOGLE_SERVICE_INFO=/Users/luklu/aitask-2026/sweethomeios/ShouDeng/GoogleService-Info.plist
   node dist/cli.js auth-check --target prod          # must end with "→ can sign custom tokens."
   ```
   The `refresh` signer cannot provision, because a new account needs a Firebase ID token. Use `iam` or `keyfile` for provisioning and deprovisioning.

## 1. Provision the bots

The bots are defined in `config/bots.prod.json`: 13 bots, uids `synthbot-*`, display names "Bot …".

```
node dist/cli.js provision --target prod                               # dry run: the exact plan, sends nothing
SYNTH_ALLOW_PROD=1 node dist/cli.js provision --target prod --apply    # does it
SYNTH_ALLOW_PROD=1 node dist/cli.js provision --target prod --apply    # again: every line "skipped" / "verified"
```

What `--apply` does, all through the public API (the same calls the app makes):

1. `GET /health`.
2. For each bot:
   - Custom token, then `signInWithCustomToken`, then `POST /v1/auth/login`.
   - If login answers 404: `POST /v1/auth/signup` with the display name, role, country and consent `2026-10-31`. No phone and no email.
   - The first time `signInWithCustomToken` runs for a bot, it creates that bot's Firebase Auth record.
3. After the first bot: the WP1 check (`GET /v1/synthetic/inbox` must answer 200).
4. Profile: `PUT /v1/user/me` (city, time zone, country, language), only where it differs.
5. Links: the guardian runs `POST /v1/invite/create` and the person runs `POST /v1/invite/accept`, only for links that are missing. There are four:
   - sh-guardian-1 → sh-person-1
   - to-guardian-1 → to-person-1
   - sh-driver-guardian-1 → sh-driver-1
   - hk-guardian-1 → hk-person-1
6. `PUT /v1/trip/auto/settings` for sh-driver-1: on, shared, places off.
7. Crew "SYNTH Jing'an": rider-1 creates it, and riders 2 and 3 join it with its code. A rider who is already in another crew is reported as failed. Provisioning never makes a bot leave a crew.
8. `GET /v1/auth/methods` must show `phone: null` for every bot.

No admin step: the runner's service account needs no Firestore (`roles/datastore.*`) role. The backend sets `synthetic: true` on each bot's user doc at sign-up, and the `synthbot-` uid prefix is the real marker. (The design doc's old step 6, an admin write of that flag with a temporary `datastore.user` grant, is not needed and not done.)

What to expect:

- Output: one JSON line per action, then a table on stderr.
- First run: `account created 13`, `link created 4`, `crew created 3`, `auto_trips updated 1`, `verify verified 13`.
- Exit codes: 0 means OK, 1 means something failed or was refused, 2 means a usage error.

Sign-in is limited to 5 per minute per IP (the auth limiter). The runner waits for the next minute window when it hits the limit, so a first provision takes about 5–6 minutes.

`synthbot-pa-guardian-1` stays unlinked on purpose. On the free plan a person can have only one guardian, so a second link gets 403 `PLAN_LIMIT`. J7 uses this bot as the "not a guardian" account.

## 2. Run the journeys on prod

Every run needs `--target prod` and `SYNTH_ALLOW_PROD=1`. Add `--dry-run` to see a plan without sending anything. Add `--results <file>` to append every JSON line to a file, which J9 summarises.

```
export SYNTH_ALLOW_PROD=1 R=~/synth/results.jsonl
node dist/cli.js run canary           --target prod --results $R   # J0  health, sign-in, /me, refresh
node dist/cli.js run location         --target prod --results $R   # J2  heartbeat + location → guardian dashboard
node dist/cli.js run live             --target prod --results $R   # J1  6-min Shanghai walk, guardian follows (≈ 7 min)
node dist/cli.js run live-toronto     --target prod --results $R   # J1  Toronto bike variant
node dist/cli.js run location-toronto --target prod --results $R   # J2  Toronto pair
node dist/cli.js run checkin          --target prod --results $R   # J3  check-in + home timer (expire half ≈ 4 min)
node dist/cli.js run auto             --target prod --results $R   # J4  automatic ride + drop-off, deleted after
node dist/cli.js run nearby           --target prod --results $R   # J5  read-only, Shanghai / Toronto / London
node dist/cli.js run crew             --target prod --results $R   # J6  shift, positions, caution, shift end
node dist/cli.js run reach            --target prod --results $R   # J8  reachability (+ HK relay if SYNTH_RELAY_BASE)
SYNTH_SOS_DRILL=on node dist/cli.js run sos --target prod --results $R   # J7  SOS drill (≈ 4 min), see below
node dist/cli.js run cleanup          --target prod --results $R   # J9  sweep + summary/YYYY-MM-DD.json next to $R
```

Suites run several journeys in one process and share sign-ins. They match the design's cadences:

| suite | journeys | cadence |
|---|---|---|
| `every-5-min` | canary, location | every 5 min |
| `every-30-min` | live | every 30 min |
| `hourly` | checkin, auto, nearby, crew, live-toronto, location-toronto | every hour |
| `twice-daily` | sos (needs `SYNTH_SOS_DRILL=on`) | twice a day |
| `daily` | cleanup | 04:00 UTC |

Example: `node dist/cli.js run hourly --target prod --results $R`. Comma lists also work, for example `run canary,nearby`.

Some steps only run at certain times by default ("auto"). Set the variable to force them:

| variable | values | default ("auto") |
|---|---|---|
| `SYNTH_LOCATION_EXTRAS` | auto, all, none | J2 pause/resume + offline replay on the first run of each hour |
| `SYNTH_TIMER_MODE` | auto, expire, dismiss, both | J3 expire half on even UTC hours, dismiss half on odd |
| `SYNTH_AUTO_PRIVACY_FLIP` | auto, on, off | J4 share off/on, at 00 UTC |
| `SYNTH_AUTO_REQUEST` | auto, on, off | J4 guardian's "turn on automatic trips" request, Monday 00 UTC |
| `SYNTH_CREW_OVERDUE` | auto, on, off | J6 overdue shift → watcher push, Monday 00 UTC |
| `SYNTH_SOS_RESOLVER` | auto, person, guardian | J7 alternates by UTC hour |
| `SYNTH_LIVE_MINUTES` | 1–60 | 6 |
| `SYNTH_SOS_QUIET_MS` | 10000–900000 | 180000 (J7 "nothing after ack" wait) |
| `SYNTH_KEEP_TRIPS` | 0–50 | 3 manual trips kept per bot |

### J7 SOS drill: the guards

J7 refuses, and sends nothing, unless all of these hold:

1. `SYNTH_SOS_DRILL=on` is set. This is checked before anything is signed in.
2. `GET /v1/synthetic/inbox` answers 200 for the bots, which means WP1 is live.
3. Every participant has `phone: null` (`/v1/auth/methods`), the dashboard row has no phone, and the emergency-contact list is empty.
4. The person's guardians and crew are bots only.

Once the drill runs:

- It always resolves the SOS, also in `finally`.
- Escalation pushes, SMS and calls go only to bot inboxes.
- J9 resolves any SOS that is still open and reports that as a failure.

## 3. Read the results

- **stderr table.** One row per step:
  - `PASS`
  - `FAIL`: the journey fails and the exit code is 1.
  - `KNOWN`: a known backend finding. It does not fail the journey.
  - `WARN`: an advisory step, such as an upstream source or a control host. It does not fail the journey.
- **stdout / `--results` file.** JSON lines:
  - a step line has `synthetic, journey, step, ok, status, latency_ms, slo, slo_met, checks[], known_failing, advisory`
  - the journey line has `journey_result, ok, failed_steps, known_failing, advisories, slo_breaches`
  ```
  jq -c 'select(.journey_result) | {j: .journey_result, ok, failed_steps, slo_breaches}' $R
  jq -c 'select(.step and (.ok|not)) | {journey, step, error, checks: [.checks[]? | select(.ok|not)]}' $R
  ```
- **Daily summary.** `run cleanup --results $R` writes `summary/YYYY-MM-DD.json` next to `$R` (or in `SYNTH_SUMMARY_DIR`). It covers the last 24 h, per journey: runs, failures, p50 and p95 latency, and SLO breaches.
- **What a bot "received".** Any bot session can read `GET /v1/synthetic/inbox?since=<ISO>&limit=200`, which returns `{userId, items[{channel, label, title, body, data, at}]}`.

Known findings. These show as `KNOWN`, not `FAIL`:

- **F1** (J2 `offline_replay_kept_newer`). `/v1/location/report` ignores the report's own timestamp, so a late offline-queue report overwrites a newer position.
- **checkin-local-day** (J9 `missed_checkin_once_per_local_day`). The missed check-in rule counts UTC days, not the person's local day.

## 4. Stop the bots

- **Pause the runner.** Stop the scheduler (Cloud Scheduler / cron), or just do not run the CLI.
- **Kill switch (backend).** Setting `SYNTHETICS_ENABLED=false` in the Functions environment makes every authenticated call by a `synthbot-*` account answer 403 `SYNTHETICS_DISABLED`, and so do bot `/v1/auth/signup`, `/login` and `/refresh` (no new sessions either). Changing the Functions environment is a production change, so it needs the owner. The guard itself (sink, no SMS or voice) does not depend on this switch.

## 5. Deprovision

```
node dist/cli.js deprovision --target prod                               # dry run: the plan
SYNTH_ALLOW_PROD=1 node dist/cli.js deprovision --target prod --apply    # deletes all 13 bot accounts
```

For each bot, in reverse fleet order, the command signs in and calls `POST /v1/user/delete`. That is the app's own account deletion (`eraseAccount`), which:

- leaves the crew
- deletes links, trips, SOS events, timers, the timeline and invites
- deletes the Firebase Auth record

A bot whose login answers 404 is reported as `absent`.

Things to know:

- **Auth records.** `signInWithCustomToken` creates a Firebase Auth record whenever it runs. Running deprovision a second time therefore leaves an empty Auth record for each `absent` bot. That record has no Firestore data, no phone and no email. To remove it, delete it in the Firebase console (Authentication, search `synthbot-`).
- **Inboxes.** `synthetic_inbox/{uid}` items are purged by the nightly `ttlCleanup` after 48 h.
- **Caution spots** (J6) cannot be deleted through the API. They use a 2 h lifetime, and the synthetic purge removes them.

## 6. Without production: the simulated run

```
(cd ../functions && npm ci)
npm run synth:sim
```

This runs, on the real backend in-process on the in-memory Firestore, with the scheduled jobs on a simulated clock:

1. `provision` (dry run, apply, and an idempotent re-run)
2. the PLAN_LIMIT check
3. every journey
4. J7's refusal when the drill is off
5. the guard invariants: no APNs push, no network, inboxes filled
6. `deprovision`

At the end it prints a PASS / KNOWN / WARN table. The Firebase emulator is not used. This Mac has no Java runtime, and the Functions emulator has a known `admin.firestore.Timestamp` blocker and also prompts for `defineString` params.
