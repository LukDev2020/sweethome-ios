# Load tests (Artillery)

Scenarios for the traffic the capacity plan is built on
(`.claude/audit-2026-12-05/concurrency.md`, "Load model"): 60 % protected people,
30 % guardians, 10 % riders.

| Scenario | What it models | Requests |
|---|---|---|
| `mix` | the steady peak-hour mix | protected: `POST /v1/heartbeat` + `POST /v1/location/report`; guardian: `GET /v1/guardian/protected-persons`, `/v1/guardian/sos/active`, `/v1/badges`; rider: `GET /v1/crew` ×2 + location report |
| `checkin-spike` | the 09:00 daily check-in reminder | 70 % `POST /v1/checkin`, guardians opening the push, background telemetry; ramps from base to ~2.5× and back |
| `sos-burst` | many SOS at once (earthquake, crush) | `POST /v1/sos/trigger` → 3 live location reports → `POST /v1/sos/resolve`; guardians woken by the push refetch |

Profiles (`--profile`): `smoke` (≤ 40 s, a few req/s — proves the scripts work),
`1k` (~1,000 req/s: the 09:00 peak at 10k users), `5k` (~5,000 req/s: normal peak
at 100k users — needs several load machines or `artillery run-fargate`).

## Safety

- **Default target: the local Firebase emulator**
  (`http://127.0.0.1:5001/demo-loadtest/us-central1/api`).
- Any other host — `*.cloudfunctions.net`, `*.run.app`, a custom domain, the relay —
  is refused unless `LOADTEST_ALLOW_PROD=1` (checked by `run.js` and again inside
  every scenario by `processor.js`, so running Artillery directly is guarded too).
  Use that only for a **staging** project. Never production: a load test there costs
  real money, fills BigQuery with fake rows, and competes with real SOS for instances.
- **Production is refused always, even with `LOADTEST_ALLOW_PROD=1`:** any URL
  containing `sweethome-b4e82`; the api's Cloud Run hosts (`api-*-uc.a.run.app`,
  `apicritical-*…`, `api-<number>.<region>.run.app` — load-test a staging project
  through its `https://us-central1-<staging-id>.cloudfunctions.net/api` URL); and a
  deny list: `LOADTEST_DENY_HOSTS` (comma-separated hosts or URLs, subdomains
  included) plus the hosts of `PUBLIC_API_BASE_URL` / `PUBLIC_LINK_BASE_URL` (custom
  domain, HK relay) from the environment and from `functions/.env` and
  `functions/.env.sweethome-b4e82`.
- `seed.js` refuses the production project outright.
- Seeded users (`lt-*`) have no device tokens or phone numbers, so SOS / check-in
  pushes, SMS and calls have nobody to reach.
- In the emulator with a `demo-*` project the backend's BigQuery calls do nothing
  (`services/bigqueryClient.ts`), so nothing leaves the machine.

## Run against the emulator

```sh
cd shoudeng-backend/functions && npm ci && npm run build
# functions/.env must give every string param a value and API_MAX_INSTANCES=100,
# or the emulator stops at a prompt (see functions/.env.example)
cd .. && JAVA_HOME=/opt/homebrew/opt/openjdk PATH=/opt/homebrew/opt/openjdk/bin:$PATH \
  npx firebase emulators:start --only functions,firestore --project demo-loadtest

# another terminal
cd shoudeng-backend/loadtest && npm ci
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 LOADTEST_USERS=200 node seed.js
LOADTEST_USERS=200 node run.js mix --profile smoke
LOADTEST_USERS=200 node run.js checkin-spike --profile smoke
LOADTEST_USERS=200 node run.js sos-burst --profile smoke
```

`LOADTEST_USERS` must be the same for `seed.js` and `run.js` (ids are derived from
it). The emulator runs functions in one Node process, so its latencies say nothing
about production — use it to check the scripts, not the capacity.

## Run against a staging project

1. A separate Firebase project (never `sweethome-b4e82`) with the backend deployed
   and its own `JWT_SECRET`.
2. Seed it (Application Default Credentials for that project):

   ```sh
   LOADTEST_ALLOW_PROD=1 LOADTEST_PROJECT=<staging-id> LOADTEST_USERS=20000 node seed.js
   ```

3. Run, writing a report:

   ```sh
   LOADTEST_ALLOW_PROD=1 LOADTEST_JWT_SECRET=<staging JWT_SECRET> LOADTEST_USERS=20000 \
     node run.js mix --profile 1k --target https://us-central1-<staging-id>.cloudfunctions.net/api \
     --output mix-1k.json
   npx artillery report mix-1k.json     # HTML report
   ```

4. Clean up: `LOADTEST_ALLOW_PROD=1 LOADTEST_PROJECT=<staging-id> LOADTEST_USERS=20000 node seed.js --delete`
   (seeded docs only; check-ins, SOS events and telemetry written by the test stay —
   use a throwaway project).

Each scenario fails (non-zero exit) above 1 % errors or its p95 limit (`ensure` in
the YAML). While it runs, watch Cloud Run instance count, Firestore latency /
contention errors, and `[RateLimit]` logs.

## Files

- `run.js` — entry point: checks the target, runs Artillery with telemetry off.
- `scenarios/*.yml` — the three scenarios and their profiles.
- `processor.js` — picks seeded users, mints tokens, builds bodies.
- `seed.js` — users, guardian links (2 people per guardian), crews of 10 riders.
- `lib/target.js` — the target check; `lib/users.js` — the population; `lib/token.js` — tokens
  (HS256 with `LOADTEST_JWT_SECRET`, or the emulator's unverified form).
- `test/` — `npm test` (target check and token format).
