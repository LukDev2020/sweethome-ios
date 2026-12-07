# synthetics: remote verification bots

The runner for the bots in `.claude/audit-2026-12-04/remote-bots.md`. This package is separate from the Functions deploy: `firebase.json` deploys `functions/` only, so nothing here ships with the backend.

Built so far:

| WP | What | Where |
|---|---|---|
| WP2 runner core | sign-in (§4), typed API client, assertions, reports, CLI, emulator/prod config | `src/auth.ts` `src/api.ts` `src/assert.ts` `src/report.ts` `src/cli.ts` `src/env.ts` `config/` |
| WP3 | WGS-84 GPX traces for Shanghai, Toronto, Montréal, Paris and Tokyo, replay at the app's upload cadence, GCJ-02 conversion, expected-value calculator | `traces/` `src/traces.ts` `src/replay.ts` `src/geo.ts` `src/expected.ts` |
| WP4–6 journeys | J0 canary, J1 Live Track (+ Toronto), J2 location (+ Toronto), J3 check-in + home timer, J4 automatic trip / drop-off, J5 nearby, J6 crew, J7 SOS drill (hard guards), J9 cleanup + daily summary | `src/journeys/` |
| WP8 | `synth travel` reachability matrix (no account) and J8 `reach` (matrix + J0/J2 through the HK relay) | `src/journeys/j8-*.ts` |
| WP9 | `synth provision` / `deprovision` for the bot fleet (dry run by default, idempotent, `synthbot-*` only) | `src/provision.ts` `src/fleet.ts` `config/bots.*.json` |
| WP11 | `npm run synth:sim`: every journey + provisioning against the real backend in-process, scheduled jobs on a simulated clock | `test/journeys.sim.test.ts` `test/helpers/sim.ts` |

Shared pieces: `src/pool.ts` (one sign-in per bot per run, waits out the auth limiter), `src/options.ts` (cadence switches), `src/journeys/util.ts`.

Still to come: Dockerfile and `infra/` (WP7), the HK systemd units (WP8, rest).

**Production: follow [RUNBOOK.md](RUNBOOK.md)** (deploy the guard, provision, run, read, deprovision).

## Use

```
npm ci && npm run build
node dist/cli.js list
node dist/cli.js traces                                   # traces and their expected values
node dist/cli.js run canary --dry-run                     # plan only, sends nothing
node dist/cli.js run hourly --target prod --dry-run       # a suite's plan (see `list`)
node dist/cli.js provision --target prod                  # the fleet plan (add --apply to do it)
node dist/cli.js run canary --target prod --dry-run       # prod plan, still sends nothing
SYNTH_ALLOW_PROD=1 node dist/cli.js run canary --target prod   # real prod run (needs bots + a signer, see below)
node dist/cli.js travel --label "hotel Wi-Fi Shanghai" --out ~/Desktop/sh-probe.json
```

Production needs `--target prod` and also `SYNTH_ALLOW_PROD=1`. The emulator target only accepts loopback URLs. Exit codes: 0 means pass, 1 means a journey or probe failed, 2 means a usage or configuration error.

Output: one JSON line per step and one per journey on stdout (for Cloud Logging, design §9), plus a table on stderr.

## Travel kit (Shanghai, no account)

```
node dist/cli.js travel --label "China Mobile hotspot" --out ~/Desktop/sh-probe-cmcc.json
node dist/cli.js travel --relay https://api.<domain> --label "hotel Wi-Fi"   # once the HK relay exists
```

The command times DNS, TCP, TLS and HTTP for each of these:

- the API (`GET /health` only)
- Firebase phone sign-in (`identitytoolkit`) and token refresh (`securetoken`), TLS only
- Sign in with Apple
- APNs (informational)
- Apple Maps links
- the privacy and terms pages
- two controls: Google (blocked in mainland China) and Baidu (reachable there)

It then prints plain-language verdicts. The JSON report holds no secrets and no local IP address. Run it without a VPN, once on hotel Wi-Fi and once on a China Mobile or China Unicom hotspot.

## Signing in (design §4)

The path is: custom token for `synthbot-*`, then Identity Toolkit `accounts:signInWithCustomToken`, then `POST /v1/auth/login`, then `POST /v1/auth/refresh` within a run.

- **API key.** The key is read at runtime from the app's `GoogleService-Info.plist` and never printed. The default path is `../../ShouDeng/GoogleService-Info.plist`, which is gitignored and exists only in the main checkout. Point to it with `SYNTH_GOOGLE_SERVICE_INFO=/path/to/GoogleService-Info.plist`. On Cloud Run, use `SYNTH_FIREBASE_API_KEY` from Secret Manager instead.
- **Bundle header.** `X-Ios-Bundle-Identifier: com.shoudeng.app` is sent by default. Set `SYNTH_IOS_BUNDLE_ID=` (empty) to drop it.
- **Key restrictions (checked 2026-12-04, read only).** The plist key is the "iOS key (auto created by Firebase)". Its API targets include `identitytoolkit.googleapis.com` and `securetoken.googleapis.com`, and `iosKeyRestrictions` is empty. So it works from a server without a new key.

Choose the signer with `SYNTH_SIGNER`:

| `SYNTH_SIGNER` | Use | Needs |
|---|---|---|
| `iam` (prod default) | IAM Credentials `signJwt` as `SYNTH_SIGNER_SA`. The access token comes from the metadata server on Cloud Run, otherwise from `gcloud auth print-access-token` (`SYNTH_GCLOUD_ACCOUNT` picks the account) | `roles/iam.serviceAccountTokenCreator` for the caller on that service account |
| `keyfile` | Local RS256 with a service-account key JSON (`SYNTH_SA_KEY_FILE` or `GOOGLE_APPLICATION_CREDENTIALS`) | A key file. Creating one is a production change. gcloud user ADC (`authorized_user`) cannot sign. |
| `refresh` | No Google credentials. `SYNTH_REFRESH_DIR/<uid>.json` (mode 0600) holds the bot's backend refresh token, and every run rotates it. For the HK box and the travel kit. | One earlier login to seed the file |
| `emulator` (emulator default) | Unsigned tokens. With `FIREBASE_AUTH_EMULATOR_HOST`, it goes through the Auth emulator. Without it, it sends an unsigned ID token that only a `FUNCTIONS_EMULATOR=true` backend accepts. | Nothing |

`node dist/cli.js auth-check --target prod` reports which path works. It is read-only and uses `testIamPermissions`.

### What this Mac has (checked 2026-12-04, read only)

- gcloud accounts: `omniwebb2024@gmail.com` is active (project `labtrain-8bdcd`) and has no access to `sweethome-b4e82`. `lucchan2022@gmail.com` has `roles/owner` on `sweethome-b4e82`.
- ADC (`~/.config/gcloud/application_default_credentials.json`) is `authorized_user` with quota project `labtrain-8bdcd`. That is user credentials, so it cannot sign locally.
- `testIamPermissions` for `lucchan2022@gmail.com` on each of `firebase-adminsdk-fbsvc@`, `sweethome-b4e82@appspot` and `561070924965-compute@` returned only `iam.serviceAccounts.actAs` and `iam.serviceAccountKeys.create`. It did **not** return `signJwt` or `signBlob`. Owner does not include token-creator permissions.
- `iamcredentials.googleapis.com` and `identitytoolkit.googleapis.com` are enabled on `sweethome-b4e82`.

So no signing path works from this Mac today. The best path needs one IAM grant, which needs the owner's OK:

```
# preferred: the runner SA of WP7 (create it first, design §3), or the Firebase admin SA
gcloud iam service-accounts add-iam-policy-binding \
  firebase-adminsdk-fbsvc@sweethome-b4e82.iam.gserviceaccount.com \
  --member=user:lucchan2022@gmail.com --role=roles/iam.serviceAccountTokenCreator \
  --project sweethome-b4e82 --account lucchan2022@gmail.com

# then, from this Mac:
export SYNTH_SIGNER=iam SYNTH_GCLOUD_ACCOUNT=lucchan2022@gmail.com \
       SYNTH_SIGNER_SA=firebase-adminsdk-fbsvc@sweethome-b4e82.iam.gserviceaccount.com \
       SYNTH_GOOGLE_SERVICE_INFO=/Users/luklu/aitask-2026/sweethomeios/ShouDeng/GoogleService-Info.plist
node dist/cli.js auth-check --target prod
```

Fallbacks, switched by env:

1. `SYNTH_SIGNER=keyfile`: needs a service-account key file. Creating a key is a production change, and an org policy may block it.
2. `SYNTH_SIGNER=refresh`: needs one earlier login through either path above to seed the refresh-token file.

## Traces (design §7)

`traces/*.gpx` are generated from `src/traces.ts` by `npm run traces`, and `npm run traces -- --check` reports drift. The anchors are WGS-84 landmark coordinates from OpenStreetMap and Wikipedia, accurate to about ±50–100 m. Legs between anchors are straight lines, not snapped to streets. No AMap or Baidu data was used. If a source is GCJ-02, convert it with `gcj02ToWgs84` first (People's Square round trip < 1 cm).

| file | km | min | profile | server band |
|---|---|---|---|---|
| shanghai-walk-jingan-peoples-square | 3.00 | 39.9 | 1.3 m/s, 2 light waits | walking |
| shanghai-ebike-jingan-loop | 3.49 | 12.9 | 5 m/s, stops at corners | cycling |
| shanghai-drive-xuhui-lujiazui | 8.08 | 13.4 | 6–16 m/s, Yan'an E Rd tunnel = 90 s with no fixes (second `<trkseg>`) | cycling (see note) |
| toronto-bike-union-highpark | 7.06 | 25.1 | 5 m/s | cycling |
| montreal-walk-oldport | 1.48 | 19.5 | 1.3 m/s | walking |
| paris-walk-marais | 2.26 | 29.3 | 1.3 m/s | walking |
| tokyo-train-shibuya-shinjuku | 3.53 | 5.9 | 12 m/s, 30 s station stops | cycling |

Note: the backend calls a trip "driving" only when the average reported speed is above 80 km/h (`routes/trip.ts` `/end`). A city drive or a train ride is therefore labelled "cycling". The calculator mirrors that rule, so assertions match the server, and the tests record it explicitly.

Replay (`src/replay.ts`) works like this:

- It emits fixes at 1 Hz.
- Each fix gets Gaussian noise with σ = accuracy/2, correlated from fix to fix (AR(1), ρ 0.995). This is like CoreLocation's filtered output.
- Accuracy is 5–15 m, 2 % of fixes are dropped, and speed jitter is ±10 %.
- Batching is the app's (`TripRecordingService.swift`): a flush at 30 points and on a 30 s timer, at most 100 points per POST, a failed batch goes back to the front, and a final flush runs at stop.
- The JSON is iOS's: whole-second ISO timestamps, with nil fields omitted.

`src/expected.ts` recomputes what `/end` returns for exactly the points sent. That is exact, because the formula and haversine are the backend's. It also recomputes what the PDF shows (`TripStats`).

## Tests

```
(cd ../functions && npm ci)   # the in-process tests mount the real backend
npm test                      # typecheck + 121 tests, ~10 s
npm run synth:sim             # only the journey simulation (WP11)
```

`test/inprocess.test.ts` runs the real `functions/src/app.ts` (the 1.1 code with the WP1 guard) on an ephemeral loopback port. It uses the backend's in-memory `fakeAdmin`, mapped in by `jest.config.js` `moduleNameMapper` (BigQuery is a no-network stub). A fake Identity Toolkit verifies RS256 custom tokens. The test covers sign-in, J0 and full GPX replays through `/v1/trip/*`.

`test/journeys.sim.test.ts` (`npm run synth:sim`) does the following:

- provisions the emulator fleet with `provision --apply`
- runs every journey with every cadence switch on
- runs the SOS drill twice (closed by the person, then by the guardian)
- checks that J7 refuses when the drill is off
- checks the guard (no APNs, no network, inboxes filled)
- deprovisions

The scheduled jobs run on their production cadence on a simulated clock (`test/helpers/sim.ts`): SOS escalation, home timers and overdue shifts, heartbeat, silent alarm, and check-in overdue. External fetches get canned empty answers for the nearby upstreams and throw for anything else.

The Firebase emulator was not used:

- This Mac has no Java runtime.
- The Functions emulator stops to prompt for the `defineString` params (TWILIO_FROM_NUMBER, …) unless a `functions/.env.<project>` provides them.
- There is a known e2e blocker: `admin.firestore.Timestamp` is undefined in the emulator.
