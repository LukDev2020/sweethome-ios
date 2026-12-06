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
   cannot be undone:**

   ```sh
   node scripts/add-advisory.js <file>.json --apply
   ```

   Running the same file again creates nothing (`EXISTS`). To correct text, withdraw
   and add a new one (new `sourceRef` / `issuedAt`).

4. To stop showing one: in the console set `travel_advisories/<id>.status` to
   `"withdrawn"` (the app stops showing it within ~1 minute; pushes already sent stay).

`travel_advisories/<id>.fanout` shows progress: `status` (`pending` → `running` →
`done`, or `skipped` when expired / `notify: false`), `countriesDone`, `sentCount`.

## How it works

- **Where someone is:** `user_telemetry/{uid}.currentCountry` (+ `currentCountryAt`).
  The location report already reverse-geocodes when the person moved ≥ 200 m; the
  country now comes from that same Google answer (`services/geocoding.ts`
  `countryCodeAt`, cached with the cell) and is written **only when it changes**.
  No extra API call per report. Cache entries written before this change carry no
  country, so a cell looked up before the deploy says nothing until it is looked up
  again (≤ 30 days); travellers move through new cells constantly, so in practice
  the country is known after the first few reports abroad.
- **Fan-out:** creating the document fires `fanOutAdvisoryOnCreate`, which queues
  page 0 per country on the `fanOutAdvisoryPage` Cloud Tasks queue. Each task reads
  200 `user_telemetry` docs `where currentCountry == XX` ordered by id, pushes them
  (20 at a time), and queues the next page. Without Cloud Tasks (emulator, failed
  enqueue) the next page runs inline.
- **Once per person:** `advisory_deliveries/{advisoryId}_{uid}` is created before the
  push; only the creator pushes. Retries, duplicate tasks and the arrival path never
  push twice (at-most-once: a crash between claim and push means that person only
  sees the card, no push). These docs expire by TTL 30 days after the advisory and
  are deleted with the account.
- **Arriving later:** when someone's `currentCountry` changes, that country's active
  advisories are pushed to them (same claims).
- **Skipped:** `notificationPrefs.advisoryAlerts == false` (Settings → "Embassy safety
  alerts", default on), last fix older than 14 days, deleted accounts, `synthbot-*`.
  The app has no quiet hours; `info` advisories are passive (no sound, no wake).
- **API:** `GET /v1/advisories?country=XX`, `GET /v1/advisories/current` (the
  caller's `currentCountry`), `GET /v1/advisories/{id}` (a tapped push). `?lang=` picks
  the language. Clients never read Firestore directly (rules default-deny).

## Deploy notes

- Indexes: `travel_advisories (countries CONTAINS, expiresAt ASC)`; TTL on
  `advisory_deliveries.expireAt`. Deploy `firestore:indexes` first.
- Functions (new, no gen-1 twin, no gap): `fanOutAdvisoryOnCreate`,
  `fanOutAdvisoryPage` (queue: ≤ 5/s, ≤ 10 concurrent, 5 attempts). The runtime
  service account needs `run.invoker` on `fanoutadvisorypage` like the SOS queues
  (GEN2-MIGRATION.md §0.3); until then pages run inline in the trigger (fine up to a
  few thousand people per country within the 9-minute limit).
- The `api` function: new routes, `advisoryAlerts` preference, country tracking in
  the location report.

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
