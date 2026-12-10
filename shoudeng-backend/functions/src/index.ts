import * as admin from "firebase-admin";
import { onRequest, Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { API_SECRETS, API_MAX_INSTANCES } from "./config/params";

// Initialize Firebase Admin SDK (before any module calls admin.firestore())
admin.initializeApp();

// Local emulator only: its proxy re-binds admin.firestore on every access, and a
// bound function loses the static helpers (Timestamp, FieldValue…), so every
// `admin.firestore.Timestamp.now()` threw there. firebase-admin builds that function
// anew on each access; wrap the builder so each one inherits the helpers through its
// prototype, which a bound function keeps. Never runs in production.
if (process.env.FUNCTIONS_EMULATOR === "true") {
  let owner: object | null = admin;
  let descriptor: PropertyDescriptor | undefined;
  while (owner && !(descriptor = Object.getOwnPropertyDescriptor(owner, "firestore"))) owner = Object.getPrototypeOf(owner);
  const build = descriptor?.get;
  if (owner && build && descriptor?.configurable) {
    Object.defineProperty(owner, "firestore", {
      configurable: true,
      get(this: unknown) {
        const fn = build.call(this) as Record<string, unknown>;
        const holder = Object.create(Object.getPrototypeOf(fn));
        for (const name of ["Timestamp", "FieldValue", "FieldPath", "GeoPoint", "Filter", "AggregateField"]) {
          if (fn[name] !== undefined) holder[name] = fn[name];
        }
        Object.setPrototypeOf(fn, holder);
        return fn;
      },
    });
  }
}

// The Express app (route modules, App Store and BigQuery clients) is loaded only
// by the `api` function. Triggers and schedulers — onSOSCreated above all — start
// without it, which shortens their cold start. (FUNCTION_TARGET is unset while the
// CLI analyses the code at deploy, so the app still loads then.) Gen 2 sets
// FUNCTION_TARGET to the export name too.
type Handler = (req: Request, res: Response) => void;
let expressApp: Handler | undefined;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const loadApp = (): Handler => (expressApp ??= require("./app").app as Handler);
const target = process.env.FUNCTION_TARGET ?? process.env.FUNCTION_NAME;
if (!target || target === "api") loadApp();

// --- Export HTTP function ---
// Gen 2 (Cloud Run): one instance serves up to 80 requests at once, so ~50× fewer
// instances (and cold starts) than gen 1's one request per instance. Every module
// the app loads must therefore be safe for concurrent requests — no per-request
// state at module level (docs/ops/GEN2-MIGRATION.md, "Concurrency rules").
// Name stays `api`: shipped apps call https://us-central1-<project>.cloudfunctions.net/api,
// which also routes to a gen-2 function of the same name.
// Secrets: Twilio (SOS SMS/voice, webhook signatures) + APNs + Google Maps + Apple /
// Alipay sign-in. Every function that can reach services/sms or services/twilio must
// bind TWILIO_SECRETS.
// Two warm instances: an SOS must not wait for a cold start, and one instance being
// replaced must not leave none.
const API_OPTIONS = {
  region: "us-central1",
  concurrency: 80,
  cpu: 1,
  memory: "1GiB",
  minInstances: 2,
  maxInstances: API_MAX_INSTANCES,
  timeoutSeconds: 60,
  invoker: "public",
  secrets: API_SECRETS,
} as const;

export const api = onRequest(API_OPTIONS, (req, res) => loadApp()(req, res));

// --- Trigger Exports ---
export { onSOSCreated } from "./triggers/onSOSCreated";

// --- Scheduled Exports ---
export { checkHeartbeatMissing } from "./scheduled/heartbeatCheck";
export { checkCheckinOverdue } from "./scheduled/checkinOverdue";
// "No sign of activity": ask the person, then each guardian, then all again (every 15 min)
export { checkInactivity } from "./scheduled/inactivityCheck";
export { ttlCleanup } from "./scheduled/ttlCleanup";
export { computeIntegrityProof } from "./scheduled/integrityProof";
export { checkHomeTimerExpiry } from "./scheduled/homeTimerCheck";
export { checkSilentAlarms } from "./scheduled/silentAlarmCheck";
export { advanceEscalations } from "./scheduled/escalationCheck";
export { checkSafetyDeadlines } from "./scheduled/safetyChecks";
// Owner-deleted emergency recordings: erased 24 h after the delete
export { purgeRecordings } from "./scheduled/recordingsPurge";
// SOS escalation steps, SOS texts and calls: Cloud Tasks queues (rate-limited to Twilio CPS)
export { runEscalationStep, sendSosSms, placeSosCall } from "./tasks";
// Org alert fan-out (the route only writes the alert) and user_telemetry denormalisation
export { fanOutOrgAlertOnCreate } from "./triggers/orgAlertFanout";
export { syncTelemetryOnSOSWrite, syncTelemetryOnGuardianLinkWrite, syncTelemetryOnCheckinCreate } from "./triggers/telemetrySync";
// Travel safety advisories: create trigger + paged fan-out queue
export { fanOutAdvisoryOnCreate, fanOutAdvisoryPage } from "./triggers/advisoryFanout";
