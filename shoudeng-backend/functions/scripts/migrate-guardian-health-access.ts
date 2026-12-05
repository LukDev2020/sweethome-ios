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
 *
 *   --before=<ISO>  required: only links created before this instant (use the deploy
 *                   time of the enforcing backend)
 *   --apply         write; without it nothing is written
 *   --project=<id>  defaults to $GCLOUD_PROJECT or sweethome-b4e82
 *
 * Selects guardian_links with status == "active" and createdAt (else acceptedAt)
 * before the cutoff; a link with neither predates those fields and counts as old.
 * Skips bot links (either uid starts with "synthbot-"). Sets canSeeHealth and
 * canHearEmergencyAudio to true and keeps every other permission (a missing one gets
 * its default). Idempotent: links that already have both are left alone. Batched
 * (400 writes per commit); each migrated link gets healthAccessMigratedAt.
 */
import admin from "firebase-admin";

const SYNTHETIC_UID_PREFIX = "synthbot-";
const BATCH_SIZE = 400;

/** Same values as DEFAULT_LINK_PERMISSIONS (src/services/guardianList.ts) */
const DEFAULT_PERMISSIONS: Record<string, boolean> = {
  canSeeLocation: true,
  canSeeBattery: true,
  canSeeHealth: false,
  canSeePhoneActivity: false,
  canHearEmergencyAudio: false,
};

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

/** The permissions a migrated link ends up with (pure). */
export function migratedPermissions(current: unknown): Record<string, boolean> {
  const p = (current ?? {}) as Record<string, unknown>;
  const out: Record<string, boolean> = { ...DEFAULT_PERMISSIONS };
  for (const k of Object.keys(DEFAULT_PERMISSIONS)) if (typeof p[k] === "boolean") out[k] = p[k] as boolean;
  out.canSeeHealth = true;
  out.canHearEmergencyAudio = true;
  return out;
}

export interface MigrationResult {
  scanned: number;
  counts: Record<Decision, number>;
  /** Of the links to migrate: the person had saved their permission screen at least once */
  savedByPerson: number;
  written: number;
  applied: boolean;
}

export async function migrateGuardianHealthAccess(opts: { cutoff: Date; apply: boolean; log?: (s: string) => void }): Promise<MigrationResult> {
  const log = opts.log ?? console.log;
  const db = admin.firestore();
  const cutoffMs = opts.cutoff.getTime();
  // Active links only (single-field filter: no composite index); dates checked here
  const snap = await db.collection("guardian_links").where("status", "==", "active").get();

  const counts: Record<Decision, number> = { migrate: 0, alreadyMigrated: 0, notActive: 0, synthetic: 0, createdAfterCutoff: 0 };
  const todo: { ref: FirebaseFirestore.DocumentReference; permissions: Record<string, boolean> }[] = [];
  let savedByPerson = 0;
  for (const d of snap.docs) {
    const data = d.data();
    const decision = classifyLink(d.id, data, cutoffMs);
    counts[decision]++;
    if (decision !== "migrate") continue;
    if (data.permissionsUpdatedAt) savedByPerson++;
    todo.push({ ref: d.ref, permissions: migratedPermissions(data.permissions) });
  }

  log(`guardian_links scanned (active): ${snap.size}`);
  for (const [k, n] of Object.entries(counts)) log(`  ${k.padEnd(20)} ${n}`);
  log(`  of which the person had saved permissions before: ${savedByPerson}`);

  let written = 0;
  if (opts.apply) {
    const now = admin.firestore.Timestamp.now();
    for (let i = 0; i < todo.length; i += BATCH_SIZE) {
      const batch = db.batch();
      for (const t of todo.slice(i, i + BATCH_SIZE)) {
        batch.update(t.ref, { permissions: t.permissions, healthAccessMigratedAt: now });
      }
      await batch.commit();
      written += Math.min(BATCH_SIZE, todo.length - i);
      log(`  committed ${written}/${todo.length}`);
    }
    log(`Done: ${written} links now have canSeeHealth and canHearEmergencyAudio on.`);
  } else {
    log(`Dry run: ${todo.length} links would be updated. Run again with --apply to write.`);
  }
  return { scanned: snap.size, counts, savedByPerson, written, applied: opts.apply };
}

/** --before=<ISO> (required), --apply, --project=<id> */
export function parseArgs(argv: string[]): { cutoff: Date; apply: boolean; project: string } | { error: string } {
  const get = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const before = get("before");
  if (!before) return { error: "--before=<ISO timestamp> is required (e.g. --before=2026-12-05T00:00:00Z)" };
  const cutoff = new Date(before);
  if (!Number.isFinite(cutoff.getTime())) return { error: `--before is not a date: ${before}` };
  const unknown = argv.filter((a) => a.startsWith("--") && !/^--(before|project)=/.test(a) && a !== "--apply");
  if (unknown.length) return { error: `unknown option(s): ${unknown.join(" ")}` };
  return { cutoff, apply: argv.includes("--apply"), project: get("project") || process.env.GCLOUD_PROJECT || "sweethome-b4e82" };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if ("error" in args) {
    console.error(`Error: ${args.error}\nUsage: node scripts/migrate-guardian-health-access.ts --before=<ISO> [--apply] [--project=<id>]`);
    process.exit(2);
  }
  admin.initializeApp({ projectId: args.project });
  console.log(`Project ${args.project}, links created before ${args.cutoff.toISOString()}, ${args.apply ? "APPLY" : "dry run"}`);
  await migrateGuardianHealthAccess({ cutoff: args.cutoff, apply: args.apply });
}

// Run only as a command, not when imported (tests)
if (/migrate-guardian-health-access\.(ts|js)$/.test(process.argv[1] ?? "")) {
  main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
}
