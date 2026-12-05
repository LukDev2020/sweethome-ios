import * as admin from "firebase-admin";
import { chunk, getDocsById } from "./batchRead";
import { mapLimit } from "./concurrency";
import { sendPushToUser } from "./push";
import { deliverableTo } from "./synthetic";

/**
 * Organisation alerts ("evacuate the Lyon office") reach every member, which can be
 * thousands of people: too many to push inside the admin's request. POST
 * /v1/org/alert only writes org_alerts/{id} (fanoutStatus "pending"); the
 * org_alerts create trigger (triggers/orgAlertFanout.ts) runs fanOutOrgAlert:
 *
 *  - members are taken ORG_ALERT_PAGE at a time; each page gets its roll-call
 *    entries in one batch, then its pushes (ORG_ALERT_PUSH_PARALLELISM at once),
 *    then one batch with every entry's pushStatus and the alert's sentCount;
 *  - roll-call ids are `${alertId}_${userId}`, so a retried run finds the entries
 *    it already made: it never creates one twice, never resets an answer, and only
 *    re-pushes members whose push never completed (pushStatus "pending");
 *  - the alert is created with targetCount (orgAlertTargets, the same selection) and
 *    gets fanoutStatus "done" (and targetCount again) at the end.
 */

const db = () => admin.firestore();

export const ORG_ALERT_PAGE = 200;
export const ORG_ALERT_PUSH_PARALLELISM = 20;

/**
 * Riders who joined through a partner link were promised the organization sees
 * totals only: never their name, place, check-ins or individual events. They are
 * left out of everything that names or contacts members one by one.
 */
export function isPartnerRider(member: admin.firestore.DocumentData): boolean {
  return member.role === "rider" || member.joinedVia === "partner_link";
}

export const rollCallId = (alertId: string, userId: string) => `${alertId}_${userId}`;

interface Target { userId: string; displayName: unknown }

/**
 * Who an alert goes to: every member of the organisation once, except the admin who
 * sent it, partner riders (isPartnerRider), anyone the sender may not reach (bots /
 * real people apart) and,
 * with a country code, members whose profile names another country. The admin's
 * answer (POST /v1/org/alert: sentCount, targetCount on the alert) and the fan-out
 * both use this, so the count shown is exactly who is notified.
 */
export async function orgAlertTargets(
  orgId: string, sentBy: string, countryCode: string | null | undefined,
): Promise<Target[]> {
  const membersSnap = await db().collection("org_members").where("orgId", "==", orgId).get();
  let targets: Target[] = [];
  const seen = new Set<string>();
  for (const d of membersSnap.docs) {
    const m = d.data();
    if (typeof m.userId !== "string" || !m.userId || m.userId === sentBy || seen.has(m.userId) || isPartnerRider(m)) continue;
    if (!deliverableTo(sentBy, m.userId, "org alert")) continue;
    seen.add(m.userId);
    targets.push({ userId: m.userId, displayName: m.displayName });
  }
  if (countryCode) {
    // Only needed to filter by country: profiles in batched reads
    const users = await getDocsById("users", targets.map((t) => t.userId));
    targets = targets.filter((t) => {
      const user = users.get(t.userId);
      return !(user && user.countryCode !== countryCode);
    });
  }
  return targets;
}

export async function fanOutOrgAlert(alertId: string): Promise<{ targets: number; sent: number } | null> {
  const alertRef = db().collection("org_alerts").doc(alertId);
  const alertSnap = await alertRef.get();
  const alert = alertSnap.data();
  if (!alert || alert.fanoutStatus !== "pending") return null;
  const { orgId, title, body, severity, countryCode, sentBy } = alert;

  // Everyone in the organisation who may be contacted one by one
  const targets = await orgAlertTargets(orgId, sentBy, countryCode);

  let sent = 0;
  for (const page of chunk(targets, ORG_ALERT_PAGE)) {
    const refs = page.map((t) => db().collection("org_roll_calls").doc(rollCallId(alertId, t.userId)));
    const existing = await db().getAll(...refs);

    // Roll-call entries first (one batch): a member can answer as soon as the push lands
    const create = db().batch();
    let creating = 0;
    page.forEach((t, i) => {
      if (existing[i].exists) return;
      create.set(refs[i], {
        alertId,
        orgId,
        userId: t.userId,
        displayName: t.displayName ?? null,
        status: "pending",
        sentAt: alert.sentAt ?? admin.firestore.Timestamp.now(),
        respondedAt: null,
        pushStatus: "pending",
      });
      creating++;
    });
    if (creating > 0) await create.commit();

    // Push everyone whose push hasn't completed (new entries, or a run that stopped mid-page)
    const toPush = page.map((t, i) => ({ t, ref: refs[i] }))
      .filter((_, i) => !existing[i].exists || existing[i].data()?.pushStatus === "pending");
    if (toPush.length === 0) continue;
    const results = await mapLimit(toPush, ORG_ALERT_PUSH_PARALLELISM, ({ t }) =>
      sendPushToUser(t.userId, {
        notification: { title, body },
        priority: severity === "critical" ? 10 : 5,
        aps: {
          sound: "default",
          // Critical Alerts are reserved for personal SOS alerts;
          // urgent organization broadcasts are Time Sensitive.
          "interruption-level": severity === "critical" ? "time-sensitive" : "active",
        },
        data: { action: "org_alert", alertId, orgId },
      }, "org alert").then((r) => !r.allFailed, (error) => {
        console.error(`[Org] alert ${alertId} push to ${t.userId} failed:`, error);
        return false;
      }));

    // Each entry's outcome and the alert's count together: a retry never counts twice
    const done = db().batch();
    toPush.forEach(({ ref }, i) => done.update(ref, { pushStatus: results[i] ? "sent" : "failed" }));
    const ok = results.filter(Boolean).length;
    done.update(alertRef, { sentCount: admin.firestore.FieldValue.increment(ok) });
    await done.commit();
    sent += ok;
  }

  await alertRef.update({
    fanoutStatus: "done",
    targetCount: targets.length,
    fanoutFinishedAt: admin.firestore.Timestamp.now(),
  });
  return { targets: targets.length, sent };
}

/** How many members confirmed they are safe (count aggregation, no counter on the alert) */
export async function rollCallConfirmedCount(alertId: string): Promise<number> {
  const snap = await db().collection("org_roll_calls")
    .where("alertId", "==", alertId)
    .where("status", "==", "confirmed")
    .count()
    .get();
  return snap.data().count;
}

