/**
 * Push notifications to a user's devices, straight through APNs (services/apns.ts).
 *
 * Messages keep the shape the code used with FCM (notification + aps + data), and
 * are turned into the payload FCM used to send to Apple: `aps.alert` from the
 * notification, data keys at the top level, `sound.critical` as 1.
 */
import * as admin from "firebase-admin";
import * as crypto from "crypto";
import { sendApns, apnsEnvironment, ApnsEnvironment, ApnsNotification, ApnsResult, APNS_MAX_PAYLOAD_BYTES } from "./apns";
import { isSyntheticUid, recordSyntheticDelivery } from "./synthetic";

/**
 * Result of a push send attempt. Used by callers to decide whether
 * to fall back to SMS.
 */
export interface PushResult {
  successCount: number;
  failureCount: number;
  allFailed: boolean;
  /**
   * Devices registered for the user (0 = no app installed). Optional so code that
   * builds a PushResult itself (tests, mocks) keeps compiling; sendPushToUser always sets it.
   */
  deviceCount?: number;
  /** The device tokens could not be read: nothing was tried (worth retrying) */
  tokenReadFailed?: boolean;
}

/**
 * For a sender inside an outbox (services/dueAt.ts), which retries a recipient only
 * when the send throws: throw when nothing was delivered although it could have been
 * (every device failed, or the tokens could not be read). A user with no device at
 * all is not an error: there is nothing to retry.
 */
export function throwIfPushFailed(r: PushResult, what: string): void {
  if (r.tokenReadFailed) throw new Error(`${what}: device tokens could not be read`);
  if (r.allFailed && (r.deviceCount ?? 0) > 0) throw new Error(`${what}: push failed on every device`);
}

export interface PushMessage {
  /** Shown as `aps.alert` unless `aps.alert` is set */
  notification?: { title: string; body: string };
  aps?: Record<string, unknown>;
  /** Custom keys, at the top level of the payload (as FCM sent them) */
  data?: Record<string, string>;
  /** Default: "background" for a content-available-only push, else "alert" */
  pushType?: "alert" | "background";
  /** Default: 5 for background pushes (Apple requires it), else 10 */
  priority?: 10 | 5;
}

/** Alerts wait up to a day for a phone that's off; a background wake is stale after an hour. */
const ALERT_TTL_SECONDS = 24 * 60 * 60;
const BACKGROUND_TTL_SECONDS = 60 * 60;

export function buildApnsNotification(msg: PushMessage, nowSeconds = Math.floor(Date.now() / 1000)): ApnsNotification {
  const aps: Record<string, unknown> = { ...(msg.aps ?? {}) };
  if (msg.notification && aps.alert === undefined) {
    aps.alert = { title: msg.notification.title, body: msg.notification.body };
  }
  // APNs wants `critical: 1`; firebase-admin used to convert `true` for us.
  if (aps.sound && typeof aps.sound === "object") {
    const sound = { ...(aps.sound as Record<string, unknown>) };
    if (typeof sound.critical === "boolean") sound.critical = sound.critical ? 1 : 0;
    aps.sound = sound;
  }
  const backgroundOnly = aps.alert === undefined && aps["content-available"] === 1;
  const pushType = msg.pushType ?? (backgroundOnly ? "background" : "alert");
  const priority = msg.priority ?? (pushType === "background" ? 5 : 10);
  const payload: Record<string, unknown> = { ...(msg.data ?? {}), aps };
  fitPayload(payload);
  return {
    payload,
    pushType,
    priority,
    expiration: nowSeconds + (pushType === "background" ? BACKGROUND_TTL_SECONDS : ALERT_TTL_SECONDS),
  };
}

/** Shortens the alert body (free text, e.g. route notes) so the payload fits Apple's 4 KB. */
function fitPayload(payload: Record<string, unknown>): void {
  const size = () => Buffer.byteLength(JSON.stringify(payload), "utf8");
  const alert = (payload.aps as Record<string, unknown>).alert as { body?: string } | undefined;
  if (size() <= APNS_MAX_PAYLOAD_BYTES || !alert || typeof alert.body !== "string") return;
  let chars = [...alert.body];
  while (chars.length > 0 && size() > APNS_MAX_PAYLOAD_BYTES) {
    chars = chars.slice(0, Math.max(0, chars.length - Math.max(16, Math.ceil(chars.length / 10))));
    alert.body = chars.join("") + "…";
  }
}

/**
 * Id of a token's doc in device_tokens: one doc per physical token, whoever
 * registered it last owns it (routes/device.ts). Docs written before this scheme
 * have the id `${uid}_${platform}`; everything reads by `userId`, so both work.
 */
export function deviceTokenDocId(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

interface Device {
  ref: admin.firestore.DocumentReference;
  token: string;
  environment: ApnsEnvironment;
  /** updatedAt when read, in ms (0 if none): tells a re-registration apart */
  updatedAtMs: number;
}

function millis(v: unknown): number {
  const t = v as { toMillis?: () => number } | undefined;
  return typeof t?.toMillis === "function" ? t.toMillis() : 0;
}

async function devicesForUser(userId: string): Promise<Device[]> {
  const snapshot = await admin.firestore()
    .collection("device_tokens")
    .where("userId", "==", userId)
    .get();
  const seen = new Set<string>();
  return snapshot.docs
    .map((doc) => ({
      ref: doc.ref,
      token: doc.data().token,
      environment: apnsEnvironment(doc.data().environment),
      updatedAtMs: millis(doc.data().updatedAt),
    }))
    .filter((d) => typeof d.token === "string" && d.token.length > 0)
    // An old `${uid}_${platform}` doc and the new doc of the same phone: one push
    .filter((d) => {
      if (seen.has(d.token)) return false;
      seen.add(d.token);
      return true;
    });
}

/** Delete a dead token, unless the phone registered (again, or a new one) in the meantime. */
async function removeDeadToken(device: Device): Promise<void> {
  const current = await device.ref.get();
  if (current.exists && current.data()?.token === device.token &&
      millis(current.data()?.updatedAt) === device.updatedAtMs) {
    await device.ref.delete();
  }
}

async function afterSend(userId: string, label: string, device: Device, r: ApnsResult): Promise<void> {
  try {
    if (r.ok && r.environment !== device.environment) {
      await device.ref.update({ environment: r.environment === "sandbox" ? "development" : "production" });
    } else if (r.unregistered) {
      await removeDeadToken(device);
      console.log(`[Push] removed ${label} token of ${userId} (${r.status || "-"} ${r.reason ?? ""})`.trim());
    }
  } catch (error) {
    console.warn(`[Push] token bookkeeping for ${userId} failed:`, error);
  }
}

/**
 * Send to every registered device of a user. Never throws.
 * `allFailed` is true when nothing was delivered (including "no device").
 */
export async function sendPushToUser(userId: string, msg: PushMessage, label = "push"): Promise<PushResult> {
  // Bot accounts (synthbot-*): record the push in their inbox, never call Apple
  if (isSyntheticUid(userId)) return sinkSyntheticPush(userId, msg, label);
  let devices: Device[];
  try {
    devices = await devicesForUser(userId);
  } catch (error) {
    console.error(`[Push] could not read device tokens of ${userId}:`, error);
    return { successCount: 0, failureCount: 0, allFailed: true, deviceCount: 0, tokenReadFailed: true };
  }
  if (devices.length === 0) return { successCount: 0, failureCount: 0, allFailed: true, deviceCount: 0 };

  const notification = buildApnsNotification(msg);
  const results = await Promise.all(devices.map((d) => sendApns(d.token, d.environment, notification)));
  await Promise.all(devices.map((d, i) => afterSend(userId, label, d, results[i])));

  const successCount = results.filter((r) => r.ok).length;
  const failures = results.filter((r) => !r.ok);
  if (failures.length > 0 && failures.some((r) => r.reason !== "NotConfigured")) {
    console.warn(`[Push] ${label} to ${userId}: ${successCount} delivered, ${failures.length} failed (` +
      failures.map((r) => `${r.status || "-"} ${r.reason ?? ""}`.trim()).join("; ") + ")");
  }
  return { successCount, failureCount: failures.length, allFailed: successCount === 0, deviceCount: devices.length };
}

/**
 * A bot's push goes to synthetic_inbox (services/synthetic.ts) and counts as
 * delivered, so callers (SOS escalation) take the same path as for a reachable
 * phone and never fall back to SMS.
 */
async function sinkSyntheticPush(userId: string, msg: PushMessage, label: string): Promise<PushResult> {
  const alert = msg.aps?.alert as { title?: unknown; body?: unknown } | undefined;
  const title = msg.notification?.title ?? (typeof alert?.title === "string" ? alert.title : null);
  const body = msg.notification?.body ?? (typeof alert?.body === "string" ? alert.body : null);
  const { alert: _alert, ...apsRest } = msg.aps ?? {};
  const ok = await recordSyntheticDelivery(userId, {
    channel: "push",
    label,
    title,
    body,
    data: { ...(msg.data ?? {}), ...(Object.keys(apsRest).length > 0 ? { aps: apsRest } : {}) },
  });
  return ok
    ? { successCount: 1, failureCount: 0, allFailed: false, deviceCount: 1 }
    : { successCount: 0, failureCount: 1, allFailed: true, deviceCount: 1 };
}

// ---------------------------------------------------------------------------
// Live Activities (guardian lock-screen alert, docs/design/inactivity-next-stop-api.md §7)
// ---------------------------------------------------------------------------
//
//   live_activity_tokens/{sha256(token)}  { userId, kind, token, environment, protectedId?, updatedAt }
//
// kind "guardianAlert": the app's push-to-start token for GuardianAlertAttributes.
// kind "guardianAlertActivity": the token of one running guardian-alert activity
// (protectedId = whose alert), which is what an `end` push needs: Apple only starts
// activities with a push-to-start token. Ends go to both kinds (a start token simply
// ignores an end); the app also ends its activity itself on the ack push.

export const LIVE_ACTIVITY_KINDS = ["guardianAlert", "guardianAlertActivity"] as const;
export type LiveActivityKind = typeof LIVE_ACTIVITY_KINDS[number];

/** A start / end that waits for a phone that's off goes stale: an hour at most. */
const LIVE_ACTIVITY_TTL_SECONDS = 60 * 60;

async function liveActivityDevices(userId: string, kind: LiveActivityKind, protectedId?: string): Promise<Device[]> {
  const snap = await admin.firestore().collection("live_activity_tokens")
    .where("userId", "==", userId)
    .where("kind", "==", kind)
    .get();
  return snap.docs
    .filter((doc) => protectedId === undefined || doc.data().protectedId === undefined || doc.data().protectedId === protectedId)
    .map((doc) => ({
      ref: doc.ref,
      token: doc.data().token,
      environment: apnsEnvironment(doc.data().environment),
      updatedAtMs: millis(doc.data().updatedAt),
    }))
    .filter((d) => typeof d.token === "string" && d.token.length > 0);
}

/**
 * One Live Activity push (`aps` with event start / update / end) to the user's
 * registered tokens of `kinds`. Never throws; a user with no token gets nothing.
 */
export async function sendLiveActivityToUser(
  userId: string, kinds: LiveActivityKind[], aps: Record<string, unknown>, label: string, protectedId?: string,
): Promise<PushResult> {
  if (isSyntheticUid(userId)) {
    const ok = await recordSyntheticDelivery(userId, { channel: "push", label, title: null, body: null, data: { aps } });
    return { successCount: ok ? 1 : 0, failureCount: ok ? 0 : 1, allFailed: !ok, deviceCount: 1 };
  }
  let devices: Device[];
  try {
    devices = (await Promise.all(kinds.map((k) => liveActivityDevices(userId, k, protectedId)))).flat();
  } catch (error) {
    console.warn(`[Push] could not read live activity tokens of ${userId}:`, error);
    return { successCount: 0, failureCount: 0, allFailed: true, deviceCount: 0, tokenReadFailed: true };
  }
  if (devices.length === 0) return { successCount: 0, failureCount: 0, allFailed: true, deviceCount: 0 };
  const nowSeconds = Math.floor(Date.now() / 1000);
  const notification: ApnsNotification = {
    payload: { aps: { timestamp: nowSeconds, ...aps } },
    pushType: "liveactivity",
    priority: 10,
    expiration: nowSeconds + LIVE_ACTIVITY_TTL_SECONDS,
  };
  const results = await Promise.all(devices.map((d) => sendApns(d.token, d.environment, notification)));
  await Promise.all(devices.map((d, i) => afterSend(userId, label, d, results[i])));
  const successCount = results.filter((r) => r.ok).length;
  return { successCount, failureCount: results.length - successCount, allFailed: successCount === 0, deviceCount: devices.length };
}
