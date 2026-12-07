import * as admin from "firebase-admin";
import { Timestamp } from "firebase-admin/firestore";
import { isSyntheticUid } from "./synthetic";

/**
 * Free trial: a new account uses the app for TRIAL_DAYS, then needs a plan (its own
 * or one a family member pays for). The demo (Explore mode, sample family) is not an
 * account and has no trial.
 *
 * - Starts at sign-up (`users/{uid}.trialStartedAt`). Accounts from before the trial
 *   existed start theirs the first time they ask (so nobody is cut off on update).
 * - Nothing is shown or enforced for someone a paid plan covers, test bots, or an
 *   account marked `trialExempt` (the App Review demo account) — set by an admin;
 *   clients can't write either field (firestore.rules, PUT /v1/user/me whitelist).
 * - The app shows the days left and, once it is over, asks for a plan. SOS keeps
 *   working either way: nothing on the server is refused because a trial ended.
 */
export const TRIAL_DAYS = 3;
const DAY_MS = 24 * 3600 * 1000;

export interface TrialInfo {
  days: number;
  startedAt: string;
  endsAt: string;
  /** Whole days left, rounded up ("3" right after sign-up, "1" on the last day, 0 when over) */
  daysLeft: number;
  expired: boolean;
}

/** The trial from its start, as of `now` */
export function trialOf(startedAt: Date, now: Date = new Date()): TrialInfo {
  const ends = new Date(startedAt.getTime() + TRIAL_DAYS * DAY_MS);
  const left = ends.getTime() - now.getTime();
  return {
    days: TRIAL_DAYS,
    startedAt: startedAt.toISOString(),
    endsAt: ends.toISOString(),
    daysLeft: left > 0 ? Math.ceil(left / DAY_MS) : 0,
    expired: left <= 0,
  };
}

function toDate(value: unknown): Date | null {
  if (value instanceof Timestamp) return value.toDate();
  if (value instanceof Date) return value;
  if (typeof value === "string" || typeof value === "number") {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * The trial for someone on the free plan (`planId` is the plan in effect for them,
 * their own or a household's); null when it doesn't apply.
 */
export async function trialFor(uid: string, planId: string, now: Date = new Date()): Promise<TrialInfo | null> {
  if (planId !== "free" || isSyntheticUid(uid)) return null;
  const ref = admin.firestore().collection("users").doc(uid);
  const doc = await ref.get();
  if (!doc.exists) return null;
  const data = doc.data() ?? {};
  if (data.trialExempt === true) return null;
  let started = toDate(data.trialStartedAt);
  if (!started) {
    // An account from before the trial existed: its trial starts now
    started = now;
    await ref.set({ trialStartedAt: Timestamp.fromDate(now) }, { merge: true });
  }
  return trialOf(started, now);
}
