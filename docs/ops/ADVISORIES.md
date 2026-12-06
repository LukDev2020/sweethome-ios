# Travel safety advisories (使馆安全提醒)

People whose phone is in a country get that country's safety advisories (Chinese
embassy / MFA notices): one push per advisory, and a card on the home screen while it
is active. Today advisories are **added by an operator**. There is no scraper: the
source and its licence are not settled (see "Automating" below).

## Adding one

1. Write a JSON file (copy one from `shoudeng-backend/functions/scripts/advisories/examples/`):

   | field | required | notes |
   |---|---|---|
   | `countries` | yes | ISO 3166-1 alpha-2, e.g. `["TH"]`, up to 30 |
   | `severity` | yes | `info` (silent, passive) · `warning` (normal push) · `critical` (Time Sensitive push; never a Critical Alert — those are for SOS) |
   | `title`, `body` | yes | objects keyed by language: `zh-Hans` and `en` required; `zh-Hant`, `fr`, `ja` optional. Title ≤ 120, body ≤ 2000 characters. Readers without their language get zh-Hant → zh-Hans, everyone else → en → zh-Hans |
   | `sourceUrl` | yes | https link to the **official notice** (embassy / MFA page). If only state-media reprints exist (e.g. a notice posted on the embassy's WeChat account), link the reprint and say so in `sourceName` |
   | `sourceName` | no | who issued it |
   | `issuedAt`, `expiresAt` | yes | ISO dates with offset. Shown and pushed only in between; at most one year apart. Pick an expiry: embassy notices have none — default to 1–3 months and re-issue if it is repeated |
   | `sourceRef` | no | the notice's own id (e.g. `th.china-embassy.gov.cn/t20261016_12042063`); with it, the document id depends only on source + ref |
   | `notify` | no | `false` = show in the app, never push |

   Write the text yourself: a short factual summary in your own words, not the
   embassy's article. Keep the hotline numbers the notice gives.

2. Dry run (reads production to see what exists, writes nothing):

   ```sh
   cd shoudeng-backend/functions
   npm run build
   node scripts/add-advisory.js scripts/advisories/examples/thailand-2026-10-16.json
   ```

3. Read the output. **`--apply` pushes everyone in the country within minutes and
   cannot be undone.** It requires an explicit `--project` (the dry run defaults to
   `$GCLOUD_PROJECT` or `sweethome-b4e82`; `--apply` never guesses):

   ```sh
   node scripts/add-advisory.js <file>.json --apply --project=sweethome-b4e82
   ```

   Running the same file again creates nothing (`EXISTS`). To correct text, withdraw
   and add a new one (new `sourceRef` / `issuedAt`).

4. To stop showing one: in the console set `travel_advisories/<id>.status` to
   `"withdrawn"` (the app stops showing it within ~1 minute; pushes already sent stay).

`travel_advisories/<id>.fanout` shows progress: `status` (`pending` → `running` →
`done`; `skipped` when expired / `notify: false` at creation; `stopped` when withdrawn
or expired while pages were running; `failed` when the backstop resumed it 12 times
without finishing), `countriesDone`, `sentCount`, `progressAt` (last page finished),
`cursors.<XX>` (next page per country), `recoveries` (backstop resumes).

## How it works

- **Where someone is:** `user_telemetry/{uid}.currentCountry` (+ `currentCountryAt`).
  The location report already reverse-geocodes when the person moved ≥ 200 m; the
  country now comes from that same Google answer (`services/geocoding.ts`
  `countryCodeAt`, cached with the cell) and is written **only when it changes**.
  No extra API call per report. Cache entries written before countries were stored
  (no `countryCode` field) are treated as stale **once**: the next lookup of such a
  cell asks Google again (one call per cell) and stores the country (or `null` if
  Google gives none; if that call fails the cached address is kept and the cell is
  not asked again). While someone's `currentCountry` is unknown, a report at the same
  place (not moved 200 m) is looked up again for the country too, at most every 30
  minutes (`countryRetryAt`), without touching the stored address — so a person
  abroad who stays put still gets a country. Fallback when nothing else is known:
  `GET /v1/advisories/current` uses the profile's `countryCode` (signup country,
  `countrySource: "profile"`) for the **list on the person's own screen only** —
  never for pushes, because it is where the account was made, not where the phone
  is (and defaults to `US` when signup could not tell).
- **Fan-out:** creating the document fires `fanOutAdvisoryOnCreate`, which queues
  page 0 per country on the `fanOutAdvisoryPage` Cloud Tasks queue. Each task reads
  200 `user_telemetry` docs `where currentCountry == XX` ordered by id, pushes them
  (20 at a time), records its progress (`fanout.progressAt`, `fanout.cursors.XX`) and
  queues the next page. Pages run inline **only** when there is no Cloud Tasks
  (emulator, tests, `SOS_TASKS_INLINE=true`) or when the enqueue call itself throws
  (e.g. `cloudtasks.enqueuer` missing). With the enqueuer role granted but
  `run.invoker` missing on `fanoutadvisorypage`, tasks ARE enqueued, every attempt
  gets 403, and Cloud Tasks drops them after 5 attempts: nobody is pushed by the
  queue.
- **Backstop** (every 5 minutes, inside `checkHeartbeatMissing`, no function of its
  own): a fan-out still `running` with no page finished for 15 minutes is resumed
  inline from its cursors (claims prevent duplicate pushes), at most 12 times; a
  delivery claim still `pending` 10 minutes after it was made is taken over and
  pushed. Without `run.invoker` this is what delivers — ~15 minutes late and at most
  ~4 minutes of pages per 15 minutes — so grant it.
- **Once per person:** `advisory_deliveries/{advisoryId}_{uid}` is created
  (`status: "pending"`) before the push; only the creator pushes, then marks it
  `sent` (or `failed` when the push service refused). Retries, duplicate tasks and
  the arrival path never push a `sent` claim again. A claim left `pending` (crash
  between claim and push) is taken over after 10 minutes by a later page or the
  backstop, 3 attempts in all, then marked `failed`. A claim write that fails for
  any reason other than "already exists" makes the page task fail and retry. These
  docs expire by TTL 30 days after the advisory, are included in the account export
  (`advisoryDeliveries`) and are deleted with the account.
- **Arriving later:** when someone's `currentCountry` changes, the location report
  queues an arrival task (`{ kind: "arrival" }`) on the same `fanOutAdvisoryPage`
  queue — only if the country has an active advisory — **before** it writes the new
  country, so a frozen or killed instance either has not recorded the country yet
  (the next report finds the arrival again) or has already queued the push. The task
  retries on failure; claims keep it to one push per advisory.
- **Skipped:** `notificationPrefs.advisoryAlerts == false` (Settings → "Embassy safety
  alerts", default on), last fix older than 14 days, deleted accounts, `synthbot-*`.
  The app has no quiet hours; `info` advisories are passive (no sound, no wake).
- **API:** `GET /v1/advisories?country=XX`, `GET /v1/advisories/current` (the
  caller's `currentCountry`), `GET /v1/advisories/{id}` (a tapped push). `?lang=` picks
  the language. Clients never read Firestore directly (rules default-deny).

## Deploy notes

- Indexes: `travel_advisories (countries CONTAINS, expiresAt ASC)`,
  `advisory_deliveries (status ASC, claimedAt ASC)` (backstop); TTL on
  `advisory_deliveries.expireAt`. Deploy `firestore:indexes` first.
- Functions (new, no gen-1 twin, no gap): `fanOutAdvisoryOnCreate`,
  `fanOutAdvisoryPage` (queue: ≤ 5/s, ≤ 10 concurrent, 5 attempts; pages and
  arrivals), and `checkHeartbeatMissing` (now also runs the advisory backstop).
- **IAM, right after the first deploy of `fanOutAdvisoryPage`** (as for the SOS
  queues, GEN2-MIGRATION.md §0.3). `cloudtasks.enqueuer` alone is NOT enough: with
  it, tasks are enqueued and then rejected (403) without `run.invoker`, and only the
  15-minute backstop delivers:

  ```sh
  SA=<runtime service account, GEN2-MIGRATION.md §0>
  gcloud run services add-iam-policy-binding fanoutadvisorypage --region us-central1 \
    --member=serviceAccount:$SA --role=roles/run.invoker --project sweethome-b4e82
  ```

  Check: `gcloud run services get-iam-policy fanoutadvisorypage --region us-central1
  --project sweethome-b4e82` lists `$SA` with `roles/run.invoker`; after an
  advisory, `fanout.status` reaches `done` within minutes (not 15+).
- The `api` function: new routes, `advisoryAlerts` preference, country tracking in
  the location report (arrival tasks need the same IAM).

## Automating (not built — decisions needed)

`services/advisorySources.ts` defines `AdvisorySource { id; fetch(since?) }`. The
operator script is `ManualFileSource`; a fetcher returns the same raw objects and goes
through the same `ingestAdvisories()` (validation, de-duplication by `sourceRef`, the
same trigger). It would run on a schedule (e.g. hourly) and should start with
`notify: false` until its output has been reviewed for a while.

Before writing one, settle per source:

1. **Licence / terms.** Can we copy, summarise or machine-translate it, and show it in
   a paid app? Chinese government sites state no open licence; written permission or
   a legal opinion is needed. Summaries in our own words with a link are the
   conservative option (what the examples do).
2. **Format.** Most sources below are HTML pages without a feed: fragile to parse,
   and a parser error can push something wrong to thousands of people. Human review
   before `notify` stays advisable.
3. **Country mapping and expiry** (notices have none).

Candidate sources (formats / licences marked "check" were not verified for this doc):

| source | what | format | licence |
|---|---|---|---|
| 中国领事服务网 cs.mfa.gov.cn — 领事直通车 / 安全提醒 (also mfa.gov.cn `/wjbzwfwpt/kzx/aqtx/`) | MFA consular safety reminders, all countries | HTML lists | none stated — ask MFA |
| Embassy sites `<cc>.china-embassy.gov.cn` (领事提醒 / 重要通知 sections) | per-country notices (the four examples come from JP, TH, ZW embassies) | HTML; URL pattern `/YYYYMM/tYYYYMMDD_<id>.htm` | none stated |
| Embassy WeChat official accounts | often first (the 2026-12-05 Saudi notice was WeChat-only) | no public API | none |
| UK FCDO travel advice — GOV.UK Content API `https://www.gov.uk/api/content/foreign-travel-advice/<country>` | per-country advice, updated on change, with change notes | JSON | **Open Government Licence v3.0** (reuse with attribution) |
| US State Dept travel advisories (travel.state.gov) | levels 1–4 per country | RSS (check) | US government work, generally public domain (check) |
| Canada travel advice (travel.gc.ca) | risk levels per country | HTML / open-data export (check) | Open Government Licence – Canada (check) |

The government feeds with open licences are easy and legal to automate, but they speak
to their own citizens (UK/US/CA), not to Chinese nationals; the Chinese notices are
what this feature is for and have no machine-readable feed or licence. Decision
needed: (a) stay manual, (b) get permission and parse the MFA/embassy pages, or
(c) add the open feeds as a second, clearly labelled category.
