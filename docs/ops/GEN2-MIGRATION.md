# Moving the backend to Cloud Functions gen 2

Why: the `api` function is gen 1, one request per instance. At the 09:00 check-in
peak that means 1,200–2,100 instances, constant cold starts, and an SOS waiting
behind telemetry for an instance (.claude/audit-2026-12-05/concurrency.md, A1).
Gen 2 (Cloud Run) serves 80 requests per instance. The same release moves SOS
escalation onto Cloud Tasks (A2, B5, B6, C1), the scheduled safety checks onto
due-at fields (B1–B4) and adds Firestore TTL policies (D1, D2, B8).

The code is ready (`functions/src/index.ts`): **every exported function is gen 2**;
none is intentionally left on gen 1. **The Firebase CLI cannot turn a gen-1
function into a gen-2 function of the same name**: `firebase deploy` stops with
"Upgrading from 1st Gen to 2nd Gen is not yet supported". Each existing function
has to be deleted and deployed again under the same name, and it is unreachable in
between. New functions (no gen-1 twin) deploy without a gap. This page is the
procedure. Nothing here has been run against production yet.

## Every function in `index.ts`

All in `us-central1` (the CLI default; `api` sets it explicitly). Secrets are bound
per function: `api` = Twilio + APNs + Google Maps + Apple / Alipay sign-in keys;
`SOS_SECRETS` = Twilio + APNs; `PUSH_SECRETS` = APNs.

**Existing gen-1 functions — delete + redeploy (gap)**

| Function | Trigger / options | What the gap means | What covers it | Phase |
|---|---|---|---|---|
| `api` | HTTPS, concurrency 80, 1 vCPU, 1 GiB, min 2, max `API_MAX_INSTANCES` (100), 60 s, public; api secrets | the app gets 404: no SOS, no telemetry, no sign-in | the app's offline queue resends telemetry; SOS retries; keep the gap to ~2–4 min at low traffic | 3 |
| `checkHeartbeatMissing` | every 5 min, 300 s, 512 MiB; PUSH — also the travel-advisory backstop (stalled fan-outs, stale delivery claims) | one run missed | next run (due-at ≤ now) | 5 |
| `checkCheckinOverdue` | every 15 min, 300 s, 512 MiB; PUSH | one run missed | next run | 5 |
| `checkSilentAlarms` | every 5 min, 300 s, 512 MiB; PUSH | one run missed | next run | 5 |
| `checkHomeTimerExpiry` | every 1 min, 300 s, 512 MiB; PUSH — home timers, crew, … (falls and safety timers moved to `checkSafetyDeadlines`) | 1–4 runs missed | next run sees every overdue timer | 5 |
| `ttlCleanup` | 03:00 Asia/Shanghai, 540 s, 512 MiB; PUSH — retention sweep + queued retention recomputes (each recompute keeps its marker with `rerunAfter` and runs a second pass on a later night, after every instance's 10-min retention cache expired) | none if not migrated across 03:00 Shanghai | — | 5 |
| `computeIntegrityProof` | 04:00 Asia/Shanghai, 540 s, 1 GiB | none if not migrated across 04:00 Shanghai | — | 5 |
| `advanceEscalations` | every 1 min, 300 s, 512 MiB, retry 0; SOS — backstop for every due escalation step | due steps wait | gen-1 `onSOSCreated` still runs steps inline — migrate it **while onSOSCreated is still gen 1** | 5 |
| `onSOSCreated` | Firestore create `sos_events/{id}`, 540 s, 512 MiB, retry off; SOS — hop 1 + crew alert, then enqueues one `runEscalationStep` task per step | a new SOS is not escalated by the trigger; **rider crew alerts wait for the backstop** | `advanceEscalations` (gen 2, already migrated) runs every due step incl. the durable "crew" step within ~1 min | 6 |

**New functions — no gen-1 twin, no gap**

| Function | Trigger / options | Why it must exist before … | Phase |
|---|---|---|---|
| `runEscalationStep` | Cloud Tasks queue; 3 attempts, 5–30 s backoff, ≤ 100/s, ≤ 200 concurrent; 300 s, 512 MiB; SOS | gen-2 `onSOSCreated` / `advanceEscalations` (they enqueue steps; a failed enqueue only falls back to the 1-min backstop) | 2 |
| `sendSosSms` | Cloud Tasks queue; ≤ `SOS_SMS_DISPATCH_PER_SECOND`/s, ≤ 50 concurrent; 60 s; SOS | escalation code that queues texts (a failed enqueue sends inline) | 2 |
| `placeSosCall` | Cloud Tasks queue; ≤ `SOS_VOICE_DISPATCH_PER_SECOND`/s, ≤ 50 concurrent; 60 s; SOS | same, for calls | 2 |
| `fanOutOrgAlertOnCreate` | Firestore create `org_alerts/{id}`, retry on, 540 s, 512 MiB; PUSH | the new `api`: `POST /v1/org/alert` only writes the alert (`fanoutStatus: "pending"`). Alerts written by the old api have no `fanoutStatus` and are ignored → no double push | 2 |
| `syncTelemetryOnSOSWrite` | Firestore write `sos_events/{id}`, retry on, 60 s | the new `api` reads `user_telemetry.activeSosId` (falls back to the query when missing or > 2 min old) | 2 |
| `syncTelemetryOnGuardianLinkWrite` | Firestore write `guardian_links/{id}`, retry on, 60 s | `guardianCount` for the dashboard (fallback: count query) | 2 |
| `syncTelemetryOnCheckinCreate` | Firestore create `checkins/{id}`, retry on, 60 s | `lastCheckInAt` + `checkinOverdueAt` for check-ins from any path (same writer as the routes: `telemetryState.noteCheckIn`) | 2 |
| `fanOutAdvisoryOnCreate` | Firestore create `travel_advisories/{id}`, retry on, 540 s, 512 MiB; PUSH — queues page 0 per country | travel advisories (operator script) | 2 |
| `fanOutAdvisoryPage` | Cloud Tasks queue; 5 attempts, 10–300 s backoff, ≤ 5/s, ≤ 10 concurrent; 300 s, 512 MiB; PUSH — advisory pages and arrival pushes; **needs `run.invoker` (step 0.3)** | the new `api` (queues arrival pushes from the location report) | 2 |
| `checkSafetyDeadlines` | every 1 min, 300 s, 512 MiB, retry 0; PUSH — unanswered falls, expired safety timers (split out of `checkHomeTimerExpiry`), unanswered safety checks (`safety_checks.dueAt`, `/v1/safety-check`) and their guardian notices | gen-2 `checkHomeTimerExpiry`, which no longer does falls / safety timers | 2 |
| `purgeRecordings` | every 60 min, 300 s, 512 MiB, retry 0 — erases emergency recordings the owner deleted, 24 h after the delete (`purgeAfter`: chunks under `recordings/<owner>/<id>/`, chunk docs, access log, key) | nothing depends on it: a deleted recording is hidden at once by the api; its `expireAt` (≤ 48 h after the delete) is the TTL backstop | 2 |

Migrate one existing function at a time; never two of the SOS pair (`onSOSCreated`,
`advanceEscalations`) at once.

## 0. Before the day (no downtime)

1. **APIs** (the CLI enables them on first gen-2 deploy, but that first deploy is
   slow and can fail with "we need a little bit longer to finish setting everything
   up" — do it beforehand, not during the api gap):

   ```sh
   gcloud services enable run.googleapis.com eventarc.googleapis.com pubsub.googleapis.com \
     cloudbuild.googleapis.com artifactregistry.googleapis.com cloudscheduler.googleapis.com \
     secretmanager.googleapis.com cloudtasks.googleapis.com --project sweethome-b4e82
   ```

2. **Runtime identity.** Gen 1 runs as `sweethome-b4e82@appspot.gserviceaccount.com`;
   gen 2 runs as the default compute account
   `<PROJECT_NUMBER>-compute@developer.gserviceaccount.com`. Whatever was granted to
   the App Engine account must also be on the compute account:

   ```sh
   PN=$(gcloud projects describe sweethome-b4e82 --format='value(projectNumber)')
   SA=$PN-compute@developer.gserviceaccount.com
   gcloud projects get-iam-policy sweethome-b4e82 --flatten=bindings[].members \
     --filter="bindings.members:serviceAccount:sweethome-b4e82@appspot.gserviceaccount.com" \
     --format='value(bindings.role)'       # compare with the same for $SA
   ```

   Needed by this code: Firestore (`roles/datastore.user`), BigQuery dataset
   `shoudeng` (`roles/bigquery.dataEditor` + `roles/bigquery.jobUser`), Storage
   (`roles/storage.objectAdmin` on the evidence bucket), and **signing URLs**
   (family feed photos, evidence bundles call `getSignedUrl` → IAM signBlob):
   `roles/iam.serviceAccountTokenCreator` for `$SA` on itself:

   ```sh
   gcloud iam service-accounts add-iam-policy-binding $SA --member=serviceAccount:$SA \
     --role=roles/iam.serviceAccountTokenCreator --project sweethome-b4e82
   ```

   (If the organisation disabled the automatic Editor grant, the compute account has
   nothing at all.) Secret access (`roles/secretmanager.secretAccessor`) is granted
   by the CLI on deploy. Alternative: run gen 2 as the App Engine account by adding
   `serviceAccount: "sweethome-b4e82@appspot.gserviceaccount.com"` to the function
   options — fewer grants to copy, but the deployer needs `iam.serviceAccountUser`.

3. **Cloud Tasks IAM** (task queues `runEscalationStep`, `sendSosSms`,
   `placeSosCall`, and the travel-advisory queue `fanOutAdvisoryPage`;
   `services/taskDispatch.ts` enqueues with
   `getFunctions().taskQueue(<name>)` from `firebase-admin/functions`). Enqueued by
   `onSOSCreated`, `advanceEscalations` and `runEscalationStep` itself (steps queue
   texts / calls and wake-ups), all running as `$SA`:

   ```sh
   # enqueue tasks
   gcloud projects add-iam-policy-binding sweethome-b4e82 \
     --member=serviceAccount:$SA --role=roles/cloudtasks.enqueuer
   # tasks carry an OIDC token of $SA: it must be allowed to act as itself …
   gcloud iam service-accounts add-iam-policy-binding $SA --member=serviceAccount:$SA \
     --role=roles/iam.serviceAccountUser --project sweethome-b4e82
   # … and to invoke the task functions (gen 2 = Cloud Run services), after phase 2
   # (fanoutadvisorypage: right after its first deploy — see the note below)
   for f in runescalationstep sendsossms placesoscall fanoutadvisorypage; do
     gcloud run services add-iam-policy-binding $f --region us-central1 \
       --member=serviceAccount:$SA --role=roles/run.invoker --project sweethome-b4e82
   done
   ```

   The CLI creates each queue (named after the function, in us-central1) with the
   retry / rate limits from `src/tasks/index.ts` on deploy; check them with
   `gcloud tasks queues list --location us-central1 --project sweethome-b4e82`. Until the IAM is in place every enqueue fails and the code falls back:
   steps run from the 1-min backstop, texts and calls are sent inline (no Twilio rate
   limiting). `SOS_TASKS_INLINE=true` in `functions/.env` turns Cloud Tasks off on
   purpose (same fallback, no error logs); leave it `false`.

   The inline fallback covers a FAILED ENQUEUE only. With `cloudtasks.enqueuer`
   granted but `run.invoker` missing, the enqueue succeeds and every delivery of the
   task is rejected (403) until Cloud Tasks drops it (5 attempts for
   `fanOutAdvisoryPage`): for SOS the 1-min backstops re-run the work; for travel
   advisories only the 5-min backstop in `checkHeartbeatMissing` resumes a fan-out
   stalled > 15 min (docs/ops/ADVISORIES.md). Grant `run.invoker` on every queue
   function in the same step as its deploy.

4. **Eventarc / Firestore triggers** (`onSOSCreated`, `fanOutOrgAlertOnCreate`, the
   three `syncTelemetryOn*`): the Firestore database location must suit
   `us-central1` (`nam5` or `us-central1`):
   `gcloud firestore databases describe --project sweethome-b4e82 --format='value(locationId)'`.
   Projects created before April 2021 also need
   `roles/iam.serviceAccountTokenCreator` for the Pub/Sub service agent
   `service-$PN@gcp-sa-pubsub.iam.gserviceaccount.com`.

5. **Params** in `functions/.env` (see `.env.example`). Each has a default except
   where noted, but a deploy must never stop at a prompt in the middle of a gap:

   | Param | Value | Read by |
   |---|---|---|
   | `API_MAX_INSTANCES` | `100` | `api` max instances |
   | `SOS_SMS_DISPATCH_PER_SECOND` | `1` (raise to the Twilio sender's throughput) | `sendSosSms` queue rate |
   | `SOS_VOICE_DISPATCH_PER_SECOND` | `1` (raise to the account's voice CPS) | `placeSosCall` queue rate |
   | `TWILIO_MESSAGING_SERVICE_SID` | `MG…`, or empty / `disabled` | SOS SMS through a Messaging Service number pool |
   | `SOS_TASKS_INLINE` | `false` | escape hatch, see step 3 |

6. **Quota.** Cloud Run in us-central1: `maxInstances × 1 vCPU` (100 vCPU) for `api`
   plus the other functions' instances must fit the project's Cloud Run CPU quota
   (IAM & Admin → Quotas, "Total CPU allocation"). Request more first if needed.

7. **Pick the window**: the quietest hour in Cloud Monitoring
   (`cloudfunctions.googleapis.com/function/execution_count`, function `api`, 7 days).
   Not 08:30–09:30 in any market (check-in spike), not across 03:00/04:00 Shanghai
   (`ttlCleanup`, `computeIntegrityProof`).

8. **Build and test** on the release commit: `cd shoudeng-backend/functions &&
   npm ci && npx tsc --noEmit && npx jest --runInBand`, then
   `cd .. && firebase deploy --only functions --dry-run` (builds and validates,
   deploys nothing). It reports the gen-1 → gen-2 upgrade error for each existing
   function — expected; that list must match the first table above.

## 1. Firestore rules, indexes and TTL policies (no downtime)

```sh
cd shoudeng-backend
firebase deploy --only firestore:rules,firestore:indexes
```

Wait until every new composite index is **READY** (console → Firestore → Indexes, or
`gcloud firestore indexes composite list`) before phase 3: the new code queries the
due-at fields, `(userId, expireAt)` on `checkins` / `arrival_reports` /
`timeline_entries` (retention recompute), and the SOS escalation backstop.

The same deploy sets the `fieldOverrides`:

- **TTL policies** (Firestore deletes a document some time — usually within a day —
  after the timestamp passes; documents without the field are never deleted):

  | Collection | TTL field | Single-field index |
  |---|---|---|
  | `rate_limits` | `expiresAt` | exempt (never queried) |
  | `nearby_cache` | `expiresAt` | exempt (never queried; `json` exempt too) |
  | `checkins` | `expireAt` | default (asc, desc, array) — queried by the retention recompute |
  | `timeline_entries` | `expireAt` | default |
  | `arrival_reports` | `expireAt` | default |
  | `advisory_deliveries` | `expireAt` (advisory expiry + 30 days) | exempt (never queried; the backstop queries `status` + `claimedAt` — composite index — and export / deletion `userId`) |
  | `safety_checks` | `expireAt` (created + 30 days) | exempt (never queried) |
  | `emergency_recordings` | `expireAt` | exempt (never queried; 30 days after the recording started, at least 7 days after a late upload, ≤ 48 h after the owner deleted it) |
  | `audio_chunks` (subcollection of `emergency_recordings`) | `expireAt` | exempt (never queried) |
  | `access_log` (subcollection of `emergency_recordings`: who played it) | `expireAt` (the recording's) | exempt (never queried) |

  Check: `gcloud firestore fields ttls list --project sweethome-b4e82` → `ACTIVE` for
  all of them (`CREATING` can take a while on a large collection). The nightly
  `ttlCleanup` sweep still removes older documents that have no `expireAt`.
- **Emergency recordings audio (Cloud Storage).** Firestore TTL deletes only the
  metadata and key; the encrypted audio under `recordings/` is removed by a bucket
  lifecycle rule (`shoudeng-backend/storage-lifecycle.json`, age 31 days, prefix
  `recordings/`). `--lifecycle-file` REPLACES the bucket's lifecycle configuration,
  so first check for an existing one and merge its rules into the file:

  ```sh
  gcloud storage buckets describe gs://$BUCKET --format="default(lifecycle_config)"
  gcloud storage buckets update gs://$BUCKET --lifecycle-file=storage-lifecycle.json
  ```

  (`BUCKET` = the default Storage bucket, console → Storage; e.g. `sweethome-b4e82.firebasestorage.app`.)
  Without the rule, audio of an expired recording stays in the bucket as
  ciphertext nobody can decrypt (its key is gone with the TTL-deleted document), but
  it still counts against storage and should be removed.
- **Index exemptions** for hot, never-queried, monotonically increasing fields
  (`user_telemetry.lastHeartbeat / fixAt / locationTimestamp`, `users.lastActiveAt`,
  `sos_events.escalationLog / escalationSent / escalationSms / escalationLeaseUntil /
  escalationQueued`), and for `emergency_recordings.key` (the wrapped recording key:
  never queried, and kept out of index entries). `escalationQueued` (the stored copy of each queued SOS text /
  call task) is a map; `sos_events.escalationDeliveryCheckAt` keeps its automatic
  single-field index — the delivery backstop queries it (`<= now`, ordered).

## 2. New functions (no downtime)

```sh
firebase deploy --only functions:runEscalationStep,functions:sendSosSms,functions:placeSosCall
# then the run.invoker grants of step 0.3
firebase deploy --only functions:fanOutOrgAlertOnCreate,functions:syncTelemetryOnSOSWrite,functions:syncTelemetryOnGuardianLinkWrite,functions:syncTelemetryOnCheckinCreate
firebase deploy --only functions:checkSafetyDeadlines
firebase deploy --only functions:fanOutAdvisoryOnCreate,functions:fanOutAdvisoryPage
# then run.invoker on fanoutadvisorypage (step 0.3 loop) — without it advisory pages
# are enqueued and dropped, and only the 5-min backstop delivers, ≥ 15 min late
firebase deploy --only functions:purgeRecordings
```

This also completes first-time gen-2 setup before any gap. Safe next to the old
gen-1 code:

- the task functions are only called by the new escalation code;
- `fanOutOrgAlertOnCreate` only fans out alerts with `fanoutStatus: "pending"` (the
  old api pushes inline and writes none);
- the `syncTelemetryOn*` triggers only update an existing `user_telemetry` doc;
- `checkSafetyDeadlines` overlaps the gen-1 `checkHomeTimerExpiry` (which still
  escalates falls and safety timers) until phase 5. Both can raise the SOS for the
  same fall; `createSOSEvent` joins an open SOS of the person, so it stays one SOS.
  An overlap is preferred over a gap here: a fall nobody answered must not wait.

## 3. api (gap: the whole app; target ≤ 4 minutes)

Before the scheduled jobs: the new api writes the due-at fields
(`heartbeatAlertDueAt` on every heartbeat, `lastCheckInAt` + `checkinOverdueAt` on
every check-in, `nextPromptAt` / `nextWindowCloseAt` on silent-alarm schedules) that
the gen-2 jobs query, and marks / clears `user_telemetry.activeSosId` on SOS
trigger / resolve. The old gen-1 jobs ignore those fields.

1. Announce nothing in-app; the app retries. Have the rollback commit checked out in
   a second terminal (Rollback below).
2. Time the deploy beforehand where possible: the gen-2 deploy itself (Cloud Build +
   Cloud Run revision) takes ~2–4 min; the gap is delete → deploy finished.
3. Run, back to back:

   ```sh
   cd shoudeng-backend
   firebase functions:delete api --region us-central1 --force && \
   firebase deploy --only functions:api
   ```

4. The URL does not change: `https://us-central1-sweethome-b4e82.cloudfunctions.net/api`
   routes to a gen-2 function of the same name, so shipped apps, the Twilio callback
   URLs and the Alipay redirect keep working. (Gen 2 also gets a `*.run.app` URL;
   don't hand it out.)

Run **Verify** (below) now, before going on.

## 4. Backfill the due-at fields (no downtime)

The gen-2 jobs only look at documents whose due-at field is set. People who have
not sent a heartbeat / check-in since phase 3 have none yet: write them once,
**after phase 3** (so everything the new api writes wins — the script only fills
fields still missing, in a transaction per document) and **before phase 5** (the
first gen-2 job would otherwise skip them):

```sh
cd shoudeng-backend/functions
npm run build                                   # the script loads lib/services/*
gcloud auth application-default login           # an account with Firestore access
node scripts/backfill-due-at.js --project=sweethome-b4e82            # dry run: counts only
node scripts/backfill-due-at.js --project=sweethome-b4e82 --apply    # writes
```

Read the dry-run counts first: `heartbeat_never_seen` (watched people with no
Firestore heartbeat — the jobs never alert for them), `checkin_reminder_on_next_run`
/ `heartbeat_alert_on_next_run` (alerts the first gen-2 run will send — a large
number means guardians get a burst of reminders; decide before `--apply`). It writes
`heartbeatAlertDueAt`, `checkinOverdueAt`, `lastCheckInAt`, `checkinAlertedFor`
for watched people and `nextPromptAt` / `nextWindowCloseAt` for enabled silent-alarm
schedules. Idempotent: run the dry run again after phase 5 — it should find nothing
left to write.

## 5. Scheduled functions (gap: one missed run each)

One at a time, checking each runs (Cloud Scheduler job
`firebase-schedule-<name>-us-central1` shows a recent successful run; logs show its
`[<Job>]` stats line) before the next:

```sh
cd shoudeng-backend
for f in checkHeartbeatMissing checkCheckinOverdue checkSilentAlarms checkHomeTimerExpiry \
         ttlCleanup computeIntegrityProof advanceEscalations; do
  firebase functions:delete $f --region us-central1 --force && firebase deploy --only functions:$f
  read -p "$f healthy? (enter to continue) "
done
```

`advanceEscalations` last in this phase, while `onSOSCreated` is still gen 1 (the old
trigger keeps running steps inline during its gap). From `checkHomeTimerExpiry`'s
swap on, falls and safety timers are `checkSafetyDeadlines`' alone.

## 6. onSOSCreated (gap: covered by advanceEscalations)

Only after `advanceEscalations` (gen 2) is healthy and the task queues have their
IAM (step 0.3):

```sh
firebase functions:delete onSOSCreated --region us-central1 --force
firebase deploy --only functions:onSOSCreated
```

SOS created in the gap are escalated by the backstop within ~1 minute, crew alert
included (durable "crew" step); hop 1 push is late by up to a minute. Keep the gap
short and check `sos_events` created in the gap afterwards.

`advanceEscalations` also runs the **delivery backstop**: an SOS text / call still
"queued" ~10 minutes after it was handed to `sendSosSms` / `placeSosCall` (task lost,
every attempt failed) is handed over again, up to 3 times (new task id `…|r<n>`),
then recorded as failed. Log lines `delivery backstop handed … over again` mean a
queue is losing tasks — check its IAM and the Twilio errors.

Twilio callback URLs carry the call record token: the Gather URL is
`/v1/voice-callback?vc=vc_<32 hex>` and the status callback
`/v1/webhooks/twilio/call-status?vc=…` (signatures cover the query, nothing to
configure). Calls placed by the old code (no `vc`) are still found by CallSid.

After it: run the SOS drill on a test account. The `runEscalationStep` queue
(`gcloud tasks queues list --location us-central1`) shows tasks; logs show no
"could not enqueue" / "enqueue to … failed; running inline" lines (those mean the
IAM of step 0.3 is missing).

## 7. Verify the api (immediately after phase 3)

```sh
curl -s https://us-central1-sweethome-b4e82.cloudfunctions.net/api/health
# {"status":"ok",...}
gcloud run services describe api --region us-central1 --project sweethome-b4e82 \
  --format='value(spec.template.metadata.annotations)'   # minScale 2, maxScale 100
cd shoudeng-backend/synthetics && node dist/cli.js run canary --target prod
```

Then, within the first 15 minutes:

- **Client IP (rate limits).** `app.set("trust proxy", trustProxy)` trusts one hop
  (two through the HK relay). Confirm gen 2 still yields the phone's address:
  1. Logs: every instance writes one `[ClientIP] sample` line for its first request
     and about 1 in 1000 after (`LOG_CLIENT_IP_SAMPLE`, on unless set to `off`):
     ```sh
     gcloud logging read 'jsonPayload.message="[ClientIP] sample"' \
       --project sweethome-b4e82 --freshness 15m --limit 50 \
       --format='table(jsonPayload.ip, jsonPayload.xForwardedFor, jsonPayload.socketPeer)'
     ```
     `ip` must be a public phone / client address that varies between lines (the
     right-most `xForwardedFor` entry, or through the relay the entry left of the
     relay's address). `ip` equal to `socketPeer`, or a Google `35.191.*` /
     `130.211.*` / `169.254.*` address on every line, means Google added a hop
     the code does not trust past: the hop count is wrong.
  2. Firestore: the IP-keyed limiters that still write documents —
     `rate_limits/inviteIp:ip:<ip>:<window>` (invite preview / accept) and
     `rate_limits/publicShare:ip:<ip>:<window>` (evidence share links, incident
     report verify) — must show varied public addresses; open an invite preview
     from your phone and find a doc with your own IP. (Sign-in and refresh limits
     are now counted in memory per instance, `auth` 30/min, so they leave no
     `auth:` / `general:` docs to look at.)
  If every address is the same Google address, every caller shares one bucket per
  limiter (30/min sign-in per instance, 120 invite checks per 10 min, 20 share-link
  opens per hour) → **roll back** and fix `config/relay.ts` (hop count) first.
- **Twilio signatures.** Webhooks are verified against
  `https://us-central1-<project>.cloudfunctions.net/api` + `req.originalUrl`. Run
  the synthetic SOS drill or place one test call: `/v1/voice-callback` and
  `/v1/webhooks/twilio/*` must not log "Invalid Twilio signature".
- Logs: no `[Config] … disabled` lines (a secret not bound/accessible), no
  `PERMISSION_DENIED` from BigQuery/Storage (step 0.2), no signBlob errors when
  opening the family feed.
- Cloud Run metrics: instance count ~2 at idle; request latency p95 back to the
  gen-1 level within minutes.
- App: sign in, location report, guardian dashboard, SOS drill on a test account.

## Rollback (api)

Rollback is the same procedure backwards and has its own gap:

```sh
git checkout <last gen-1 release commit>       # index.ts with functions.runWith(...).https.onRequest
cd shoudeng-backend/functions && npm ci && npm run build && cd ..
firebase functions:delete api --region us-central1 --force && \
firebase deploy --only functions:api
```

Roll back for: health check failing after 10 min, sign-in rate limits shared
(above), Twilio signatures failing, error rate > 2 % for 10 min. A slow gen-2
instance count or cost alone is tuned with `API_MAX_INSTANCES` / redeploy, not
rolled back.

The other phases roll back the same way per function (delete, deploy the gen-1
commit). The new functions of phase 2 can stay — they do nothing for the old code —
except `fanOutOrgAlertOnCreate` / `checkSafetyDeadlines`, which are harmless next to
it (see phase 2). The fields written by the new code (due-at fields, `activeSosId`,
`guardianCount`, `lastCheckInAt`, `expireAt`, trail subcollection) are ignored by
the old code; TTL policies keep deleting expired `rate_limits` / `nearby_cache` /
`expireAt` documents (remove a policy with
`gcloud firestore fields ttls update expireAt --collection-group=checkins --disable-ttl`).
Escalation is the one mixed-version risk: an SOS open while `onSOSCreated` and
`advanceEscalations` run different versions can get a step twice (different lease
schemes) — keep their swaps (and rollbacks) close together and at a quiet time.

## Cost

Two minimum instances (1 vCPU, 1 GiB) idle at Cloud Run's idle rate: roughly
$25–30 a month in us-central1 (check current pricing), against today's one 512 MB
gen-1 minimum instance. Under load, 80 requests share an instance's CPU, so cost
per request drops by roughly the concurrency actually achieved.

## Concurrency rules (for everyone changing `functions/src`)

One gen-2 instance runs up to 80 requests of the same module instance at once:

- No per-request data in module-level variables (`let currentUser`, a "current
  locale" global, a shared buffer). Pass it through `req` / function arguments.
- Caches are fine, but bounded (`TtlCache` in `services/concurrency.ts`, never a
  bare growing `Map`), and on a miss share the work in flight (`singleFlight`), or 80
  concurrent misses make 80 upstream calls — see `cachedNearbyAlerts` (memory →
  shared `nearby_cache` → upstream) and `fetchGdacs` in `services/nearbyAlerts.ts`,
  `reverseGeocode`, the share-link history cache in `services/evidence.ts`.
- Fan-out over a list: `mapLimit` (or `pLimit` for ad-hoc work) from
  `services/concurrency.ts` — the one implementation; don't add another.
- BigQuery: the one lazily built client in `services/bigqueryClient.ts`; never
  `new BigQuery()` in a module.
- Credentials that are refreshed on error (APNs JWT) must not be refreshed once per
  failing request: `services/apns.ts` reuses a token re-signed in the last minute.
- Lazy singletons built synchronously (`client ??= new X()`) are safe; an `async`
  initialiser needs the promise cached, not the result.
- Fire-and-forget work after the response is sent (e.g. `touchLastActive`) may be
  throttled like on gen 1 — never rely on it for anything that must happen.

Audit 2026-12-05 of module-level state reachable from the api: `presence.lastWrite`,
`apns` sessions / JWT / in-flight count, `twilio` / `sms` clients, `payment`
verifiers, `appleSignIn` key cache, `config/relay` cache, `config/params` report set,
`index` app loader — safe (synchronous, or shared on purpose). Fixed: nearby-alerts
cache and GDACS cache (stampede), APNs forced JWT refresh (burst → Apple's
TooManyProviderTokenUpdates), the per-person SOS location throttle in
`services/sosTracking.ts` (now a bounded `TtlCache`). `appleSignIn` refetches Apple's keys on an unknown
`kid` without sharing the fetch — harmless (rare), left as is.

## Load testing before each step up

`shoudeng-backend/loadtest/README.md`: Artillery scenarios for the traffic mix, the
09:00 check-in spike and an SOS burst. Run them against a **staging** project at
~1k req/s and ~5k req/s before relying on these limits; never against production.
