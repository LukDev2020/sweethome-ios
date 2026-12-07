#!/usr/bin/env node
/**
 * Add travel safety advisories (使馆安全提醒) from a JSON file. docs/ops/ADVISORIES.md
 * explains the fields; examples in scripts/advisories/examples/.
 *
 * Usage (Application Default Credentials: `gcloud auth application-default login`):
 *
 *   cd shoudeng-backend/functions
 *   npm run build
 *   node scripts/add-advisory.js scripts/advisories/examples/thailand-2026-10-16.json            # dry run
 *   node scripts/add-advisory.js scripts/advisories/examples/thailand-2026-10-16.json --apply --project=sweethome-b4e82   # writes
 *
 * --project=<id>: a dry run defaults to $GCLOUD_PROJECT or sweethome-b4e82 (read only).
 * --apply REQUIRES an explicit --project=<id>: it pushes real people, so the project
 * is never guessed from the environment.
 *
 * The file holds one advisory, an array, or { "advisories": [...] }. Every advisory is
 * validated first; if any is invalid nothing is written. The document id comes from
 * the source + sourceRef (else sourceUrl + issuedAt + countries), so running the same
 * file twice creates nothing the second time ("exists").
 *
 * --apply creates travel_advisories/{id}; the create trigger (fanOutAdvisoryOnCreate)
 * then pushes everyone whose phone is in one of the countries, once each, unless the
 * advisory has "notify": false. There is no undo for a push: run the dry run first
 * and read it. To stop an advisory showing, set status "withdrawn" on its document.
 */
const path = require("path");
const os = require("os");
const admin = require("firebase-admin");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const file = args.find((a) => !a.startsWith("--"));
const explicitProject = (args.find((a) => a.startsWith("--project=")) || "").slice("--project=".length).trim();
const projectId = explicitProject || process.env.GCLOUD_PROJECT || "sweethome-b4e82";

if (!file) {
  console.error("usage: node scripts/add-advisory.js <advisory.json> [--apply --project=<id>]");
  process.exit(2);
}
if (apply && !explicitProject) {
  console.error("--apply writes (and pushes everyone in the country): name the project explicitly, e.g. --project=sweethome-b4e82");
  process.exit(2);
}

admin.initializeApp({ projectId });
const { ManualFileSource, ingestAdvisories } = require("../lib/services/advisorySources");

(async () => {
  const items = await ingestAdvisories(new ManualFileSource(path.resolve(file)), admin.firestore(), {
    apply,
    createdBy: `script:${os.userInfo().username}`,
    toTimestamp: (d) => admin.firestore.Timestamp.fromDate(d),
  });
  for (const item of items) {
    if (item.outcome === "invalid") {
      console.log(`#${item.index} INVALID`);
      for (const e of item.errors) console.log(`    - ${e}`);
      continue;
    }
    const a = item.advisory;
    console.log(`#${item.index} ${item.outcome.toUpperCase()} ${item.id}`);
    console.log(`    ${a.severity} ${a.countries.join(",")} ${a.issuedAt.toISOString()} → ${a.expiresAt.toISOString()} notify=${a.notify}`);
    console.log(`    zh-Hans: ${a.title["zh-Hans"]}`);
    console.log(`    en:      ${a.title.en}`);
    console.log(`    source:  ${a.sourceUrl}`);
  }
  const invalid = items.filter((i) => i.outcome === "invalid").length;
  if (invalid) {
    console.log(`\n${invalid} invalid — nothing written.`);
    process.exit(1);
  }
  console.log(apply
    ? `\nproject ${projectId}: ${items.filter((i) => i.outcome === "created").length} created, ${items.filter((i) => i.outcome === "exists").length} already there.`
    : `\nDry run on ${projectId}: nothing written. Add --apply to create (and push) the WOULD-CREATE ones.`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
