# Moving the backend to Cloud Functions gen 2

Why: the `api` function is gen 1, one request per instance. At the 09:00 check-in
peak that means 1,200–2,100 instances, constant cold starts, and an SOS waiting
behind telemetry for an instance (.claude/audit-2026-12-05/concurrency.md, A1).
Gen 2 (Cloud Run) serves 80 requests per instance.

The code is ready (`functions/src/index.ts`). **The Firebase CLI cannot turn a gen-1
function into a gen-2 function of the same name**: `firebase deploy` stops with
"Upgrading from 1st Gen to 2nd Gen is not yet supported". Each function has to be
deleted and deployed again under the same name, and it is unreachable in between.
This page is the procedure. Nothing here has been run against production yet.

| Function | New options | What the gap means | What covers it |
|---|---|---|---|
| `api` | concurrency 80, 1 vCPU, 1 GiB, min 2, max `API_MAX_INSTANCES` (100), 60 s, public | the app gets 404: no SOS, no telemetry, no sign-in | the app's offline queue resends telemetry; SOS retries; keep the gap to ~2–4 min at low traffic |
| `onSOSCreated` | (escalation workstream) | a new SOS is not escalated inline; **rider crew alerts are not sent** | `advanceEscalations` runs every minute and picks up every SOS (`escalationNextAt` = trigger time, set by the api) |
| `advanceEscalations` | (escalation workstream) | escalation steps due in the gap wait | `onSOSCreated` runs steps inline for up to 270 s — migrate it **while onSOSCreated is still gen 1** |
| `checkHomeTimerExpiry` | (scheduled workstream) | 1-min runs missed | the next run sees every overdue timer (queries are "due ≤ now") |
| `checkHeartbeatMissing`, `checkSilentAlarms` | (scheduled workstream) | one 5-min run missed | next run |
| `checkCheckinOverdue` | (scheduled workstream) | one 15-min run missed | next run |
| `ttlCleanup` (03:00 Shanghai), `computeIntegrityProof` (04:00 Shanghai) | (scheduled workstream) | none, if not migrated across 03:00/04:00 Shanghai | — |

Migrate one function at a time; never two of the SOS pair (`onSOSCreated`,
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

   Cloud Tasks only matters once task-queue functions (escalation steps / Twilio
   sends, plan P1) exist; enabling it early is harmless.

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

3. **Eventarc / Firestore trigger** (for `onSOSCreated`): the Firestore database
   location must suit `us-central1` (`nam5` or `us-central1`):
   `gcloud firestore databases describe --project sweethome-b4e82 --format='value(locationId)'`.
   Projects created before April 2021 also need
   `roles/iam.serviceAccountTokenCreator` for the Pub/Sub service agent
   `service-$PN@gcp-sa-pubsub.iam.gserviceaccount.com`.

4. **Params.** Add `API_MAX_INSTANCES=100` to `functions/.env` (see `.env.example`).
   Without it `firebase deploy` stops at a prompt — bad in the middle of the gap.

5. **Quota.** Cloud Run in us-central1: `maxInstances × 1 vCPU` (100 vCPU) must fit
   the project's Cloud Run CPU quota (IAM & Admin → Quotas, "Total CPU allocation").
   Request more first if needed.

6. **Pick the window**: the quietest hour in Cloud Monitoring
   (`cloudfunctions.googleapis.com/function/execution_count`, function `api`, 7 days).
   Not 08:30–09:30 in any market (check-in spike), not across 03:00/04:00 Shanghai
   (`ttlCleanup`, `computeIntegrityProof`).

7. **Build and test** on the release commit: `cd shoudeng-backend/functions &&
   npm ci && npx tsc --noEmit && npx jest --runInBand`, then
   `cd .. && firebase deploy --only functions --dry-run` (builds and validates,
   deploys nothing). It reports the gen-1 → gen-2 upgrade error for each migrated
   function — expected; that list is your migration checklist.

## 1. Deploy what has no gen-1 twin (no downtime)

Firestore rules/indexes first if the release changes them, then any brand-new
functions (for example task-queue handlers) on their own:
`firebase deploy --only firestore:rules,firestore:indexes` →
`firebase deploy --only functions:<newName>`. This also completes first-time gen-2
setup before any gap.

## 2. Scheduled functions (gap: one missed run each)

For each scheduled function, once its file is gen 2 (scheduled workstream):

```sh
cd shoudeng-backend
firebase functions:delete checkHomeTimerExpiry --region us-central1 --force
firebase deploy --only functions:checkHomeTimerExpiry
```

Do `advanceEscalations` in this phase, while `onSOSCreated` is still gen 1.
Check each one runs (Cloud Scheduler job `firebase-schedule-<name>-us-central1`
shows a recent successful run; logs) before the next.

## 3. onSOSCreated (gap: covered by advanceEscalations, crew alerts excepted)

Only after `advanceEscalations` is healthy (gen 1 or gen 2):

```sh
firebase functions:delete onSOSCreated --region us-central1 --force
firebase deploy --only functions:onSOSCreated
```

SOS created in the gap are escalated by the backstop within ~1 minute (hop 1 push
is late by up to a minute). Riders' crew alerts for those SOS are **not** sent — no
backstop exists (audit A2); keep this gap short and check
`sos_events` created in the gap afterwards.

## 4. api (gap: the whole app; target ≤ 4 minutes)

1. Announce nothing in-app; the app retries. Have the rollback commit checked out in
   a second terminal (step 7).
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

### Verify (immediately)

```sh
curl -s https://us-central1-sweethome-b4e82.cloudfunctions.net/api/health
# {"status":"ok",...}
gcloud run services describe api --region us-central1 --project sweethome-b4e82 \
  --format='value(spec.template.metadata.annotations)'   # minScale 2, maxScale 100
cd shoudeng-backend/synthetics && node dist/cli.js run canary --target prod
```

Then, within the first 15 minutes:

- **Client IP (rate limits).** `app.set("trust proxy", trustProxy)` trusts one hop.
  Confirm gen 2 still yields the phone's address: new `rate_limits` docs for
  `auth:<ip>:<window>` (and `general:<ip>:…` from `/v1/auth/refresh`) must show varied public addresses, and a sign-in from
  your phone must create one with your own IP. If every key shows the same Google
  address, everybody shares the 5/min sign-in bucket → **roll back** and fix
  `config/relay.ts` (hop count) first.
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

### Rollback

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

## Cost

Two minimum instances (1 vCPU, 1 GiB) idle at Cloud Run's idle rate: roughly
$25–30 a month in us-central1 (check current pricing), against today's one 512 MB
gen-1 minimum instance. Under load, 80 requests share an instance's CPU, so cost
per request drops by roughly the concurrency actually achieved.

## Concurrency rules (for everyone changing `functions/src`)

One gen-2 instance runs up to 80 requests of the same module instance at once:

- No per-request data in module-level variables (`let currentUser`, a "current
  locale" global, a shared buffer). Pass it through `req` / function arguments.
- Caches are fine, but on a miss share the work in flight (a `Map<key, Promise>`),
  or 80 concurrent misses make 80 upstream calls — see `routes/nearby.ts` and
  `fetchGdacs` in `services/nearbyAlerts.ts`.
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
TooManyProviderTokenUpdates). `appleSignIn` refetches Apple's keys on an unknown
`kid` without sharing the fetch — harmless (rare), left as is.

## Load testing before each step up

`shoudeng-backend/loadtest/README.md`: Artillery scenarios for the traffic mix, the
09:00 check-in spike and an SOS burst. Run them against a **staging** project at
~1k req/s and ~5k req/s before relying on these limits; never against production.
