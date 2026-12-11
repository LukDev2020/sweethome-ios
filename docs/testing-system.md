# Testing system: probes and crawler

The hand-written tests check what someone thought to check. This system checks the whole surface:
it finds every backend route at runtime and every screen it can reach in the app. A new route or
screen is covered the day it lands, with nothing to write.

| Layer | Where | Looks for | Runs |
|---|---|---|---|
| Authorization probe | `functions/src/__tests__/probe/probe.authz.test.ts` | One family reading or changing another family's data | `npm run test:probe` |
| Input probe (fuzz) | `probe/probe.fuzz.test.ts` | 500s, stack traces, stored input that breaks later reads | `npm run test:probe` |
| Contract probe | `probe/probe.contract.test.ts` + `ShouDengTests/ProbeContractTests.swift` | Server answers the app can't decode, or decodes with data lost | `npm test` + the iOS unit tests |
| Explore crawler | `ShouDengUITests/ExploreCrawlerUITests.swift` | Crashes, raw string keys, placeholders, English in Chinese, unlabeled buttons, dead ends | By hand (slow, see below) |

## Backend: the probe world

`probe/world.ts` builds two families and an outsider in the in-memory Firestore (`helpers/fakeAdmin`),
then lives a day of family A through the real API: location, check-in, home timer, trip and points,
visits, family post and comment, medical card and share link, contacts, itinerary, safe zones,
consulate, arrival, silent alarm, claim report, an SOS with a voice note, a safety check, a recording,
a crew, an invite. Family A's data carries a canary (`ZQXA`) and a position nobody else has
(43.6789123, -79.4567891), so any of it showing up elsewhere is visible.

`probe/routes.ts` lists every route from the live Express app (206 today) and, per route, the body,
query and path fields its source reads. `probe/solver.ts` reads the 400 answers ("x must be one of
a, b") and retries until the route answers 2xx, so the probes reach real handler code, not only
validation (151 of 204 routes reach 2xx; the rest need org, crew, webhook signatures or an auth provider).

### Authorization probe

Every route is called by the outsider, family B's person, family B's guardian and nobody (no token),
aimed at family A's ids. Oracles:

- **LEAK**: the answer carries A's canary or position
- **WRITE**: one of A's documents changed or disappeared (whole-store snapshot diff)
- **NEW-A**: a new document names family A (an SOS raised for A by a stranger)
- **5XX**: the server failed

Routes whose only key is a secret the caller was handed (medical-card share link, invite code,
report verification id) are listed apart as BY-SECRET, not counted as leaks.

Calibration: removing the `mayView` check from `GET /v1/trip/:tripId` gives 6 LEAK findings.

### Input probe

The owner and the guardian send 21 hostile values (null, wrong types, huge strings, prototype keys,
operators, deep objects, NaN, emoji, …) into every body, query and path field, plus whole-body shapes.
Oracles: **5XX**, **TRACE** (a stack trace or file path in the answer), and **POISON**: after a
write, the parameterless GETs of both callers are replayed; one that now fails was broken by what
was stored. POISON findings are pinned by rebuilding the world and replaying only that input.

### Contract probe

56 calls the app makes (GETs and the answers of writes) are recorded from the probe world into
`ShouDengTests/ContractFixtures/probe/*.json`. The backend test fails when an answer's shape
(keys and types) drifts from the recorded file; `UPDATE_CONTRACT_FIXTURES=1 npm test -- probe.contract`
rewrites them. On iOS, `ProbeContractTests` decodes every file with the app's own types and decoder,
and fails when a lossy list dropped an item.

### Baselines

`probe/baseline.authz.json` and `probe/baseline.fuzz.json` list known findings. The suites fail only
on a finding not in the list, so a known bug doesn't block other work, and a fixed one should be
taken out of the list. Full findings go to `/tmp/probe-authz.json`, `/tmp/probe-fuzz.json`,
`/tmp/probe-coverage.json`.

`npm test` runs the contract probe; the authorization and input probes (about 20k calls, several
minutes) run with `npm run test:probe`, before a deploy or nightly.

## iOS: the Explore crawler

Explore Mode runs the whole app offline on the sample family. The crawler launches it as each role
and home style (Mom simple / standard / rider, Sarah; English and Chinese), then on every screen
reads one accessibility snapshot, checks it, and taps every button not on the skip list (SOS, call,
share, buy, delete, record, …), three levels deep, scrolling three pages per screen. It goes back
with the nav Back button, a close/done button, or a sheet swipe; when nothing works it reports
**STUCK** and relaunches.

Checks per screen: **CRASH**, **RAW-KEY** (`tut.something` on screen), **PLACEHOLDER**
(`Optional(`, `nil`, `%@`, `NaN`, …), **ENGLISH** (an English sentence in the Chinese UI),
**NO-LABEL** (a button VoiceOver can't name), **STUCK**.

Findings print as `CRAWL|kind|run|screen|detail` and are attached as JSON to the test result.

The crawler is opt-in (it skips itself otherwise, so CI and normal test runs don't spend
~50 minutes on it). Run one pass:

```bash
TEST_RUNNER_RUN_CRAWLER=1 xcodebuild test-without-building -project ShouDeng.xcodeproj -scheme ShouDeng \
  -destination "id=<sim>" -derivedDataPath /tmp/dd-shoudeng -parallel-testing-enabled NO \
  -only-testing:ShouDengUITests/ExploreCrawlerUITests/testCrawl_mom_simple_en
```

Before a run, turn on Reduce Motion in the simulator: the app then has no endless animation
(floating SOS pulse, fresh drop-off pin), which XCUITest otherwise waits on:

```bash
xcrun simctl spawn <sim> defaults write com.apple.Accessibility ReduceMotionEnabled -bool true
```

Known limits:

- Run it on a quiet machine (or CI). With many simulators booted (load average above ~30),
  XCUITest's own waits ("Setting up automation session", "Wait for app to idle", the first
  element query) time out after 15–30 minutes each while the app sits idle.
- A tap that changes the screen in place (a step, a choice, a tip: same title, half the texts
  kept) is not treated as a new screen; a tap that closes a flow back to a screen higher up
  the path carries on from that level instead of reporting STUCK.

- Each pass has a 420 s budget. XCUITest sometimes hangs for many minutes in "Setting up automation
  session" on a relaunch; the crawler relaunches only when it has to.
- A drag level with the home globe turns the globe instead of scrolling; the crawler starts its
  drags clear of any map.
- SwiftUI's `Menu` nests an unlabeled button inside the labeled one; the crawler ignores buttons
  inside a labeled button, and doesn't tap the nav Back button (labeled with the previous title).

## What it found (2026-12-10)

Backend (all fixed, regression tests in `src/__tests__/probeFindings.test.ts`, baselines now empty):

- **F1** `PUT /v1/duty-schedule` with `slots` not a list → 500. Now 400; slot entries and
  `dayOfWeek` are checked too.
- **F2** `POST /v1/auth/signup` with an empty `signupToken` and a bad `idToken` → 500. Now 401,
  as login answers.
- **F3** A user doc with only a few fields (a merge write landing after the account was deleted,
  while its access token was still valid) → `GET /me` 500, and sign-in / refresh treated it as an
  account. Now `isAccountDoc` (a role and a name) decides everywhere; `/me` fills every field the
  app decodes; consent writes no longer bring a deleted account's doc back.

iOS (fixed): the emergency directory sheet had no margins; reaction buttons read "hands.clap" to
VoiceOver; the floating SOS pulse and the drop-off pin ignored Reduce Motion.

Checked with no finding: 206 routes × other family / outsider / no token (0 leaks, 0 writes);
no stack trace or stored hostile value; 56 server answers decode in the app.
