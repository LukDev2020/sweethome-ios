/**
 * One-off migration for the health / emergency-audio permissions (audit 2026-12-04, T3).
 *
 * The API and the rules now require permissions.canSeeHealth === true for a guardian
 * to see the medical card, and permissions.canHearEmergencyAudio === true to read the
 * person's SOS voice notes. Before that, every active guardian had both. Product
 * decision: guardians linked BEFORE the fix keep that access (the person can switch
 * it off); links made after keep the defaults (both off).
 *
 * Usage (Node >= 22.18 runs .ts directly, a MODULE_TYPELESS_PACKAGE_JSON warning is
 * harmless; Application Default Credentials,
 * `gcloud auth application-default login`):
 *
 *   cd shoudeng-backend/functions
 *   node scripts/migrate-guardian-health-access.ts --before=2026-12-05T00:00:00Z            # dry run: counts only
 *   node scripts/migrate-guardian-health-access.ts --before=2026-12-05T00:00:00Z --apply    # writes
 *   node scripts/migrate-guardian-health-access.ts --before=... --skip-saved [--apply]       # leaves links the person saved
 *
 *   --before=<ISO>  required: only links created before this instant (use the deploy
 *                   time of the enforcing backend)
 *   --apply         write; without it nothing is written
 *   --skip-saved    leave alone links whose permissions the person has saved at least
 *                   once (permissionsUpdatedAt set): they may have chosen health / audio
 *                   off on purpose. Default: those are migrated too. The dry run prints
 *                   the count both ways so you can choose.
 *   --project=<id>  defaults to $GCLOUD_PROJECT or sweethome-b4e82
 *
 * Selects guardian_links with status == "active" and createdAt (else acceptedAt)
 * before the cutoff; a link with neither predates those fields and counts as old.
 * Skips bot links (either uid starts with "synthbot-"). Sets only the fields
 * permissions.canSeeHealth and permissions.canHearEmergencyAudio that are not already
 * true (every other permission is left as stored) and healthAccessMigratedAt.
 *
 * Each link is written on its own with a precondition: it must not have changed since
 * the scan (lastUpdateTime). A link the person changed meanwhile is NOT written and is
 * counted as "changed since scan"; run again to pick it up with what is stored now.
 * Idempotent: links that already have both are left alone.
 */
import admin from "firebase-admin";

const SYNTHETIC_UID_PREFIX = "synthbot-";
/** Links written at once (each its own write, so one precondition failure stops no other) */
const CHUNK_SIZE = 100;

export type Decision = "migrate" | "alreadyMigrated" | "notActive" | "synthetic" | "createdAfterCutoff";

function millisOf(v: unknown): number | null {
  const t = v as { toMillis?: () => number } | null | undefined;
  return typeof t?.toMillis === "function" ? t.toMillis() : null;
}

/** What the migration does with one guardian_links document (pure). */
export function classifyLink(id: string, data: Record<string, unknown>, cutoffMs: number): Decision {
  if (data.status !== "active") return "notActive";
  // Either side a bot (doc id is {guardianId}_{protectedPersonId})
  const bot = (u: unknown) => typeof u === "string" && u.startsWith(SYNTHETIC_UID_PREFIX);
  if (bot(data.guardianId) || bot(data.protectedPersonId) || bot(id) || id.includes(`_${SYNTHETIC_UID_PREFIX}`)) return "synthetic";
  const created = millisOf(data.createdAt) ?? millisOf(data.acceptedAt);
  if (created !== null && created >= cutoffMs) return "createdAfterCutoff";
  const p = (data.permissions ?? {}) as Record<string, unknown>;
  if (p.canSeeHealth === true && p.canHearEmergencyAudio === true) return "alreadyMigrated";
  return "migrate";
}

/**
 * The fields a migrated link gets (pure): dotted paths, only the switches that are
 * not already true, so nothing else in the stored permissions map is rewritten.
 */
export function migrationFields(current: unknown): Record<string, true> {
  const p = (current ?? {}) as Record<string, unknown>;
  const out: Record<string, true> = {};
  if (p.canSeeHealth !== true) out["permissions.canSeeHealth"] = true;
  if (p.canHearEmergencyAudio !== true) out["permissions.canHearEmergencyAudio"] = true;
  return out;
}

export interface PlannedUpdate {
  ref: FirebaseFirestore.DocumentReference;
  fields: Record<string, true>;
  /** The link's update time when scanned: the write is refused if it changed since */
  lastUpdateTime: FirebaseFirestore.Timestamp;
  /** The person had saved their permission screen at least once */
  savedByPerson: boolean;
}

export interface MigrationPlan {
  scanned: number;
  counts: Record<Decision, number>;
  /** Every link to migrate (the default, saved ones included) */
  todo: PlannedUpdate[];
}

/** Read-only: every active link and what the migration would write to it. */
export async function planMigration(cutoff: Date): Promise<MigrationPlan> {
  const cutoffMs = cutoff.getTime();
  // Active links only (single-field filter: no composite index); dates checked here
  const snap = await admin.firestore().collection("guardian_links").where("status", "==", "active").get();
  const counts: Record<Decision, number> = { migrate: 0, alreadyMigrated: 0, notActive: 0, synthetic: 0, createdAfterCutoff: 0 };
  const todo: PlannedUpdate[] = [];
  for (const d of snap.docs) {
    const data = d.data();
    const decision = classifyLink(d.id, data, cutoffMs);
    counts[decision]++;
    if (decision !== "migrate") continue;
    todo.push({ ref: d.ref, fields: migrationFields(data.permissions), lastUpdateTime: d.updateTime, savedByPerson: !!data.permissionsUpdatedAt });
  }
  return { scanned: snap.size, counts, todo };
}

const isFailedPrecondition = (e: unknown) => {
  const err = e as { code?: unknown; message?: unknown };
  return err?.code === 9 || err?.code === "failed-precondition" || /FAILED_PRECONDITION/.test(String(err?.message ?? ""));
};

/**
 * Writes the planned updates, one document at a time with its lastUpdateTime
 * precondition. A link changed since the scan is skipped and counted (never
 * overwritten); any other failure is counted and logged, and the run goes on.
 */
export async function applyMigration(todo: PlannedUpdate[], log: (s: string) => void = console.log):
  Promise<{ written: number; changedSinceScan: number; failed: number }> {
  const now = admin.firestore.Timestamp.now();
  let written = 0, changedSinceScan = 0, failed = 0;
  for (let i = 0; i < todo.length; i += CHUNK_SIZE) {
    const results = await Promise.allSettled(todo.slice(i, i + CHUNK_SIZE).map((t) =>
      t.ref.update({ ...t.fields, healthAccessMigratedAt: now }, { lastUpdateTime: t.lastUpdateTime })));
    results.forEach((r, j) => {
      if (r.status === "fulfilled") { written++; return; }
      if (isFailedPrecondition(r.reason)) { changedSinceScan++; return; }
      failed++;
      log(`  write failed for ${todo[i + j].ref.id}: ${(r.reason as Error)?.message ?? r.reason}`);
    });
    log(`  ${Math.min(i + CHUNK_SIZE, todo.length)}/${todo.length} done (${written} written)`);
  }
  return { written, changedSinceScan, failed };
}

export interface MigrationResult {
  scanned: number;
  counts: Record<Decision, number>;
  /** Of the links to migrate: the person had saved their permission screen at least once */
  savedByPerson: number;
  /** Links that would be (or were to be) written with this run's options */
  selected: number;
  /** Left alone by --skip-saved */
  skippedSaved: number;
  written: number;
  /** Changed by someone between the scan and the write: not written (run again) */
  changedSinceScan: number;
  /** Other write errors */
  failed: number;
  applied: boolean;
}

export async function migrateGuardianHealthAccess(opts: { cutoff: Date; apply: boolean; skipSaved?: boolean; log?: (s: string) => void }): Promise<MigrationResult> {
  const log = opts.log ?? console.log;
  const plan = await planMigration(opts.cutoff);
  const savedByPerson = plan.todo.filter((t) => t.savedByPerson).length;
  const selected = opts.skipSaved ? plan.todo.filter((t) => !t.savedByPerson) : plan.todo;

  log(`guardian_links scanned (active): ${plan.scanned}`);
  for (const [k, n] of Object.entries(plan.counts)) log(`  ${k.padEnd(20)} ${n}`);
  log(`  of which the person had saved permissions before: ${savedByPerson}`);
  log(`  to update by default (saved ones included): ${plan.todo.length}`);
  log(`  to update with --skip-saved:                ${plan.todo.length - savedByPerson}`);

  let result = { written: 0, changedSinceScan: 0, failed: 0 };
  if (opts.apply) {
    log(`Writing ${selected.length} links${opts.skipSaved ? ` (--skip-saved: ${savedByPerson} left alone)` : ""}...`);
    result = await applyMigration(selected, log);
    log(`Done: ${result.written} links now have canSeeHealth and canHearEmergencyAudio on.`);
    if (result.changedSinceScan) log(`  ${result.changedSinceScan} changed since the scan and were NOT written: run again to pick them up.`);
    if (result.failed) log(`  ${result.failed} failed (see above): run again.`);
  } else {
    log(`Dry run: ${selected.length} links would be updated${opts.skipSaved ? " (--skip-saved)" : ""}. Run again with --apply to write.`);
  }
  return {
    scanned: plan.scanned, counts: plan.counts, savedByPerson,
    selected: selected.length, skippedSaved: plan.todo.length - selected.length,
    ...result, applied: opts.apply,
  };
}

/** --before=<ISO> (required), --apply, --skip-saved, --project=<id> */
export function parseArgs(argv: string[]): { cutoff: Date; apply: boolean; skipSaved: boolean; project: string } | { error: string } {
  const get = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const before = get("before");
  if (!before) return { error: "--before=<ISO timestamp> is required (e.g. --before=2026-12-05T00:00:00Z)" };
  const cutoff = new Date(before);
  if (!Number.isFinite(cutoff.getTime())) return { error: `--before is not a date: ${before}` };
  const unknown = argv.filter((a) => a.startsWith("--") && !/^--(before|project)=/.test(a) && a !== "--apply" && a !== "--skip-saved");
  if (unknown.length) return { error: `unknown option(s): ${unknown.join(" ")}` };
  return { cutoff, apply: argv.includes("--apply"), skipSaved: argv.includes("--skip-saved"), project: get("project") || process.env.GCLOUD_PROJECT || "sweethome-b4e82" };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if ("error" in args) {
    console.error(`Error: ${args.error}\nUsage: node scripts/migrate-guardian-health-access.ts --before=<ISO> [--apply] [--skip-saved] [--project=<id>]`);
    process.exit(2);
  }
  admin.initializeApp({ projectId: args.project });
  console.log(`Project ${args.project}, links created before ${args.cutoff.toISOString()}, ${args.apply ? "APPLY" : "dry run"}${args.skipSaved ? ", --skip-saved" : ""}`);
  await migrateGuardianHealthAccess({ cutoff: args.cutoff, apply: args.apply, skipSaved: args.skipSaved });
}

// Run only as a command, not when imported (tests)
if (/migrate-guardian-health-access\.(ts|js)$/.test(process.argv[1] ?? "")) {
  main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
}
