import * as admin from "firebase-admin";

/**
 * "Who's online" on the protected person's home: when each guardian last used the
 * app. Every authenticated request counts, but a user is written at most once per
 * THROTTLE_MS per server instance, and never in a way that can fail the request.
 *
 * The write is awaited (bounded by WRITE_BUDGET_MS): on gen 2 an instance's CPU is
 * throttled once the response is sent, so a fire-and-forget write could stall or be
 * lost. Only the request that wins the throttle pays for it.
 */
export const THROTTLE_MS = 5 * 60 * 1000;
/** Longest a request waits for the lastActiveAt write before going on without it */
export const WRITE_BUDGET_MS = 1500;
const lastWrite = new Map<string, number>();

export function shouldTouch(uid: string, now = Date.now()): boolean {
  const prev = lastWrite.get(uid);
  if (prev !== undefined && now - prev < THROTTLE_MS) return false;
  if (lastWrite.size > 50000) lastWrite.clear();
  lastWrite.set(uid, now);
  return true;
}

/** Tests only */
export function __resetPresenceThrottle(): void {
  lastWrite.clear();
}

export async function touchLastActive(uid: string): Promise<void> {
  if (!uid || !shouldTouch(uid)) return;
  let write: Promise<unknown>;
  try {
    write = admin.firestore().collection("users").doc(uid)
      .update({ lastActiveAt: admin.firestore.FieldValue.serverTimestamp() })
      .catch(() => { /* a missing user doc or a blip: not worth failing anything */ });
  } catch {
    // Admin not initialised (unit tests): nothing to record
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    write,
    new Promise<void>((resolve) => { timer = setTimeout(resolve, WRITE_BUDGET_MS); }),
  ]);
  if (timer) clearTimeout(timer);
}
