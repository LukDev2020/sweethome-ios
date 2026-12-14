import express from "express";
import cors from "cors";
import { UPLOAD_JSON_LIMIT } from "./routes/family";
import { RECORDING_JSON_LIMIT } from "./routes/recordings";
import { FEEDBACK_JSON_LIMIT } from "./routes/feedback";
import { trustProxy, clientIpSampler } from "./config/relay";
import { idGuard } from "./middleware/idGuard";

// The Express API, separate from index.ts so tests can mount the full app
// (exact production middleware order) without the Cloud Functions wrappers.

// --- Express App ---
export const app = express();
// No framework fingerprint in every response (X-Powered-By: Express)
app.disable("x-powered-by");
// iOS-only app: no web origins needed in production.
// Allow all origins only in emulator for local testing.
app.use(
  cors({
    origin: process.env.FUNCTIONS_EMULATOR === "true" ? true : false,
  })
);
// Family photo uploads are base64 JSON (~0.5–1 MB): give that one route a bigger
// limit. It parses first, so the global 100 kB parser below skips the body.
app.use("/v1/family/upload", express.json({ limit: UPLOAD_JSON_LIMIT }));
app.use("/v1/family/upload", (err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err?.type === "entity.too.large") {
    res.status(413).json({ error: "File too large", code: "UPLOAD_TOO_LARGE" });
    return;
  }
  next(err);
});
// Emergency recording chunks are base64 JSON (~55 kB each): their own limit too.
app.use("/v1/recordings", express.json({ limit: RECORDING_JSON_LIMIT }));
app.use("/v1/recordings", (err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err?.type === "entity.too.large") {
    res.status(413).json({ error: "Chunk too large", code: "UPLOAD_TOO_LARGE" });
    return;
  }
  next(err);
});
// Feedback with a screenshot (base64 JPEG ≤ 2 MB) and the diagnostic log: its own limit.
app.use("/v1/feedback", express.json({ limit: FEEDBACK_JSON_LIMIT }));
app.use("/v1/feedback", (err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err?.type === "entity.too.large") {
    res.status(413).json({ error: "Feedback too large", code: "UPLOAD_TOO_LARGE" });
    return;
  }
  next(err);
});
app.use(express.json());
// Twilio posts application/x-www-form-urlencoded
app.use(express.urlencoded({ extended: false }));
// Behind Google's front end: trust one proxy hop so req.ip is the client address
// Google saw (X-Forwarded-For entries further left are spoofable) — plus, when that
// address is our Hong Kong relay (TRUSTED_RELAY_IPS), the one the relay saw.
app.set("trust proxy", trustProxy);
// A sampled log line of req.ip vs X-Forwarded-For (deploy check; LOG_CLIENT_IP_SAMPLE=off disables)
app.use(clientIpSampler());
// Ids Firestore can't use ("a/b", "__x__", …): 404 / 400 here, not a 500 in the route
app.use(idGuard);

// --- Route Imports ---
import authRoutes from "./routes/auth";
import userRoutes from "./routes/user";
import inviteRoutes from "./routes/invite";
import guardianRoutes from "./routes/guardian";
import protectedRoutes from "./routes/protected";
import telemetryRoutes from "./routes/telemetry";
import sosRoutes from "./routes/sos";
import deviceRoutes from "./routes/device";
import safezoneRoutes from "./routes/safezone";
import dutyRoutes from "./routes/duty";
import familyRoutes from "./routes/family";
import webhookRoutes from "./routes/webhooks";
import timelineRoutes from "./routes/timeline";
import homeTimerRoutes from "./routes/homeTimer";
import arrivalRoutes from "./routes/arrival";
import itineraryRoutes from "./routes/itinerary";
import medicalCardRoutes from "./routes/medicalCard";
import emergencyTextRoutes from "./routes/emergencyText";
import organizationRoutes from "./routes/organization";
import insuranceRoutes from "./routes/insurance";
import consulateRoutes from "./routes/consulate";
import voiceNoteRoutes from "./routes/voiceNote";
import silentAlarmRoutes from "./routes/silentAlarm";
import badgeRoutes from "./routes/badges";
import widgetRoutes from "./routes/widget";
import coverageRoutes from "./routes/coverage";
import tripRoutes from "./routes/trip";
import placesRoutes from "./routes/places";
import emergencyContactRoutes from "./routes/emergencyContacts";
import feedbackRoutes from "./routes/feedback";
import crewRoutes from "./routes/crew";
import watchBackRoutes from "./routes/watchBack";
import voiceRoutes from "./routes/voice";
import safetyEventRoutes from "./routes/safetyEvents";
import safetyTimerRoutes from "./routes/safetyTimer";
import nearbyRoutes from "./routes/nearby";
import syntheticRoutes from "./routes/synthetic";
import advisoryRoutes from "./routes/advisories";
import safetyCheckRoutes from "./routes/safetyCheck";
import recordingRoutes from "./routes/recordings";
import { createRateLimiter, RATE_LIMITS } from "./middleware/rateLimit";

/**
 * A router whose module loads on the first request under its prefix, not at cold
 * start. For rarely used route modules (payments, evidence, incident reports) so
 * a new instance serves its first requests sooner. require() is synchronous, so
 * concurrent first requests still load the module once.
 */
function lazyRouter(load: () => express.Router): express.RequestHandler {
  let router: express.Router | undefined;
  return (req, res, next) => (router ??= load())(req, res, next);
}
/* eslint-disable @typescript-eslint/no-var-requires */
const evidenceRoutes = lazyRouter(() => require("./routes/evidence").default);
const paymentRoutes = lazyRouter(() => require("./routes/payment").default);
const incidentReportRoutes = lazyRouter(() => require("./routes/incidentReports").default);
/* eslint-enable @typescript-eslint/no-var-requires */

// --- Mount Routes ---
// Phase 1: Auth & Users
// Per caller IP, counted in memory (no hot Firestore document per carrier-NAT
// address). Sign-in / sign-up need a provider-signed token, so the limit only stops
// floods. Session refresh, the provider list and Alipay's return trip carry no
// guessable secret and everyone does them: a far higher ceiling, never fail-closed.
const authLimiter = createRateLimiter(RATE_LIMITS.auth, (req) => `ip:${req.ip || "unknown"}`);
const authLightLimiter = createRateLimiter(RATE_LIMITS.authRefresh, (req) => `ip:${req.ip || "unknown"}`);
const LIGHT_AUTH_PATHS = new Set(["/refresh", "/providers", "/alipay/callback", "/alipay/complete", "/methods"]);
app.use("/v1/auth", (req, res, next) => (LIGHT_AUTH_PATHS.has(req.path) ? authLightLimiter : authLimiter)(req, res, next), authRoutes);
app.use("/v1/user", userRoutes);

// Phase 2: Relationships & Core Data
app.use("/v1/invite", inviteRoutes);
app.use("/v1/guardian", guardianRoutes);
app.use("/v1/protected", protectedRoutes);
app.use("/v1/safe-zone", safezoneRoutes);
app.use("/v1/safe-zones", safezoneRoutes);
app.use("/v1/duty-schedule", dutyRoutes);

// Phase 2.5: Family Feed
app.use("/v1/family", familyRoutes);

// Twilio voice callbacks (public, Twilio-signed)
app.use("/v1", voiceRoutes);

// Phase 3: Telemetry
app.use("/v1", telemetryRoutes);

// Phase 4: SOS & Push
app.use("/v1/sos", sosRoutes);
app.use("/v1/device", deviceRoutes);

// Mount SOS routes at /v1 as well so /v1/voice-call resolves to sosRoutes' /voice-call handler
app.use("/v1", sosRoutes);

// Phase 5: Evidence & Analytics
app.use("/v1/evidence", evidenceRoutes);

// Phase 6: Payment & Webhooks
app.use("/v1/payment", paymentRoutes);
app.use("/v1/webhooks", webhookRoutes);

// Phase 5.5: Timeline
app.use("/v1/timeline", timelineRoutes);

// Diagnostics (crash reports) — uses user route prefix
app.use("/v1", userRoutes);

// Phase 7: Daily Use (Iteration 1)
app.use("/v1/home-timer", homeTimerRoutes);
app.use("/v1/safety-timer", safetyTimerRoutes);
app.use("/v1/arrival-report", arrivalRoutes);
app.use("/v1/itinerary", itineraryRoutes);

// Phase 8: Emergency Utility (Iteration 2)
app.use("/v1/medical-card", medicalCardRoutes);
app.use("/v1/emergency-text", emergencyTextRoutes);

// Phase 9: Organization / B2B (Iteration 3)
app.use("/v1/org", organizationRoutes);

// Phase 10: Insurance & Data (Iteration 4)
app.use("/v1/insurance", insuranceRoutes);

// Phase 11: Consulate Hotline (global embassy data + user selection)
app.use("/v1/consulate", consulateRoutes);

// Phase 12: SOS Voice Notes
app.use("/v1/sos", voiceNoteRoutes);

// Phase 13: Silent Alarm (沉默即报警)
app.use("/v1/silent-alarm", silentAlarmRoutes);

// Phase 14: Badge Counts, Widget Data, Coverage Info
app.use("/v1/badges", badgeRoutes);
app.use("/v1/widget", widgetRoutes);
app.use("/v1/coverage", coverageRoutes);

// Phase 15: Trip Recording & History
app.use("/v1/trip", tripRoutes);
// Places stayed (automatic trips, 1.1)
app.use("/v1/places", placesRoutes);

// Personal emergency contacts (SMS fallback when there are no guardians)
app.use("/v1/emergency-contacts", emergencyContactRoutes);
// Settings → Feedback: what people write to the team
app.use("/v1/feedback", feedbackRoutes);
// Rider crews: mutual SOS alerts, shifts, caution spots
app.use("/v1/crew", crewRoutes);
// Family watch back: the person cared for looks after their guardian too
app.use("/v1/watch-back", watchBackRoutes);
// Detected falls (and the server-side SOS when the phone never answers)
app.use("/v1/safety-events", safetyEventRoutes);
// Incident reports for police: data + hashes, sealed files, public verify
app.use("/v1/incident-reports", incidentReportRoutes);
// Disasters, traffic and crime around a point (public sources)
app.use("/v1/nearby", nearbyRoutes);
// Safety check (确认平安): "Are you safe?" answered with the safe codeword
app.use("/v1/safety-check", safetyCheckRoutes);
// Emergency audio recordings: encrypted chunks, owner + guardians with emergency audio
app.use("/v1/recordings", recordingRoutes);
// Remote verification bots (synthbot-* accounts only): their recorded pushes / SMS / calls
app.use("/v1/synthetic", syntheticRoutes);
// Travel safety advisories (embassy notices) for the country the phone is in
app.use("/v1/advisories", advisoryRoutes);

// --- Health check ---
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "shoudeng-backend",
    timestamp: new Date().toISOString(),
  });
});

