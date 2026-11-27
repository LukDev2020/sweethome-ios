import * as admin from "firebase-admin";
import * as functions from "firebase-functions";
import { API_SECRETS } from "./config/params";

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

// The Express app (37 route modules, App Store and BigQuery clients) is loaded only
// by the `api` function. Triggers and schedulers — onSOSCreated above all — start
// without it, which shortens their cold start. (FUNCTION_TARGET is unset while the
// CLI analyses the code at deploy, so the app still loads then.)
type Handler = (req: functions.https.Request, res: functions.Response) => void;
let expressApp: Handler | undefined;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const loadApp = (): Handler => (expressApp ??= require("./app").app as Handler);
const target = process.env.FUNCTION_TARGET ?? process.env.FUNCTION_NAME;
if (!target || target === "api") loadApp();

// --- Export HTTP function ---
// Secrets: Twilio (SOS SMS/voice, webhook signatures) + Google Maps (geocoding).
// Every function that can reach services/sms or services/twilio must bind TWILIO_SECRETS.
// One warm instance: an SOS must not wait for a cold start (~a few dollars a month).
export const api = functions
  .runWith({ secrets: API_SECRETS, minInstances: 1, memory: "512MB" })
  .https.onRequest((req, res) => loadApp()(req, res));

// --- Trigger Exports ---
export { onSOSCreated } from "./triggers/onSOSCreated";

// --- Scheduled Exports ---
export { checkHeartbeatMissing } from "./scheduled/heartbeatCheck";
export { checkCheckinOverdue } from "./scheduled/checkinOverdue";
export { ttlCleanup } from "./scheduled/ttlCleanup";
export { computeIntegrityProof } from "./scheduled/integrityProof";
export { checkHomeTimerExpiry } from "./scheduled/homeTimerCheck";
export { checkSilentAlarms } from "./scheduled/silentAlarmCheck";
export { advanceEscalations } from "./scheduled/escalationCheck";
