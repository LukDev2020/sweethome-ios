#!/usr/bin/env node
/**
 * One-off backfill of the due-at fields the scheduled safety checks now read
 * (concurrency hardening 2026-12-05, services/dueAt.ts). Run it right after the
 * backend with the due-at jobs is deployed: until then, a watched person who has not
 * sent a heartbeat / check-in since the deploy is not looked at by the new jobs.
 *
 * Usage (Application Default Credentials: `gcloud auth application-default login`):
 *
 *   cd shoudeng-backend/functions
 *   npm run build
 *   node scripts/backfill-due-at.js            # dry run: counts only, writes nothing
 *   node scripts/backfill-due-at.js --apply    # writes
 *   node scripts/backfill-due-at.js --project=<id>   # default $GCLOUD_PROJECT or sweethome-b4e82
 *
 * For every watched person (active guardian link), user_telemetry/{uid} gets, if missing:
 *   heartbeatAlertDueAt = lastHeartbeat + 30 min (none if never seen, or already alerted
 *                         for that silence: heartbeatAlertedFor == lastHeartbeat)
 *   checkinOverdueAt    = last check-in (else account creation) + 8 h; if the old job
 *                         already reminded today (missedCheckIn timeline entry), tomorrow
 *                         08:00 local, with checkinAlertedFor = today
 *   lastCheckInAt       = newest checkins doc
 * For every enabled silent_alarm_schedules doc without them: nextPromptAt / nextWindowCloseAt.
 *
 * Only fields still missing are written, in a transaction per document, so anything a
 * heartbeat or check-in wrote after the deploy wins. Idempotent: run again any time.
 * "heartbeat_never_seen" counts watched people with no Firestore heartbeat at all:
 * the jobs never alert for them (the old per-person BigQuery fallback is gone).
 */
const admin = require("firebase-admin");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const projectId = (args.find((a) => a.startsWith("--project=")) || "").slice("--project=".length)
  || process.env.GCLOUD_PROJECT || "sweethome-b4e82";
admin.initializeApp({ projectId });

const { backfillDueFields, silentAlarmDueFields, localDateOf, zonedTimeToUtc } = require("../lib/services/dueAt");
const { mapLimit } = require("../lib/services/concurrency");
const { watchedPersonIdPages } = require("../lib/services/watchedPeople");

const db = admin.firestore();
const counts = {};
const bump = (k, n = 1) => { counts[k] = (counts[k] || 0) + n; };

async function remindedToday(uid, tz, nowMs) {
  const dayStart = zonedTimeToUtc(localDateOf(nowMs, tz), 0, 0, tz);
  const snap = await db.collection("timeline_entries")
    .where("userId", "==", uid)
    .where("type", "==", "missedCheckIn")
    .where("timestamp", ">=", admin.firestore.Timestamp.fromMillis(dayStart))
    .limit(1)
    .get();
  return !snap.empty;
}

async function latestCheckinMs(uid) {
  const snap = await db.collection("checkins").where("userId", "==", uid).orderBy("timestamp", "desc").limit(1).get();
  const t = snap.empty ? null : snap.docs[0].get("timestamp");
  return t && typeof t.toMillis === "function" ? t.toMillis() : null;
}

async function backfillPerson(uid, nowMs) {
  const telRef = db.collection("user_telemetry").doc(uid);
  const [tel, user] = await Promise.all([telRef.get(), db.collection("users").doc(uid).get()]);
  if (!user.exists) { bump("person_no_user_doc"); return; }
  const userData = user.data();
  const input = {
    telemetry: tel.data(),
    user: userData,
    latestCheckinMs: await latestCheckinMs(uid),
    remindedToday: await remindedToday(uid, userData.timeZone, nowMs),
    nowMs,
  };
  const { set, notes } = backfillDueFields(input);
  notes.forEach((n) => bump(n));
  if (Object.keys(set).length === 0) return;
  bump("telemetry_docs_to_write");
  if (!apply) return;
  await db.runTransaction(async (tx) => {
    const fresh = (await tx.get(telRef)).data() || {};
    // Only what is still missing (a heartbeat / check-in since the scan wins)
    const write = Object.fromEntries(Object.entries(set).filter(([k]) => fresh[k] === undefined));
    if (Object.keys(write).length) tx.set(telRef, write, { merge: true });
  });
  bump("telemetry_docs_written");
}

async function backfillSchedules(nowMs) {
  let after;
  for (;;) {
    let q = db.collection("silent_alarm_schedules").where("enabled", "==", true)
      .orderBy(admin.firestore.FieldPath.documentId()).limit(500);
    if (after) q = q.startAfter(after);
    const page = await q.get();
    await mapLimit(page.docs, 20, async (doc) => {
      bump("silent_schedules_enabled");
      const data = doc.data();
      if (data.nextWindowCloseAt !== undefined && data.nextPromptAt !== undefined) return;
      const tz = data.timeZone || (await db.collection("users").doc(doc.id).get()).data()?.timeZone;
      bump("silent_schedules_to_write");
      if (!apply) return;
      await db.runTransaction(async (tx) => {
        const fresh = (await tx.get(doc.ref)).data();
        if (!fresh || fresh.nextWindowCloseAt !== undefined) return;
        tx.update(doc.ref, silentAlarmDueFields(fresh, tz, nowMs));
      });
      bump("silent_schedules_written");
    });
    if (page.size < 500) return;
    after = page.docs[page.docs.length - 1];
  }
}

async function main() {
  const nowMs = Date.now();
  console.log(`${apply ? "APPLY" : "DRY RUN"} on ${projectId}`);
  const seen = new Set();
  for await (const ids of watchedPersonIdPages()) {
    const fresh = ids.filter((id) => !seen.has(id));
    fresh.forEach((id) => seen.add(id));
    await mapLimit(fresh, 20, async (uid) => {
      try {
        await backfillPerson(uid, nowMs);
      } catch (error) {
        bump("person_error");
        console.error(`${uid}:`, error.message || error);
      }
    });
  }
  counts.watched_people = seen.size;
  await backfillSchedules(nowMs);
  for (const [k, v] of Object.entries(counts).sort()) console.log(`  ${String(v).padStart(7)}  ${k}`);
  if (!apply) console.log("Nothing written. Re-run with --apply to write.");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
