import { Router, Request, Response, NextFunction } from "express";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter } from "../middleware/rateLimit";
import {
  SafetyCheckError, createSafetyCheck, respondToSafetyCheck, sendProactiveSafe, pendingForPerson,
  getSafetyCheck, latestForGuardian, escalateSafetyCheck, requestSettings, setRequestsAllowed, reportSafeWordChange,
} from "../services/safetyCheck";

/**
 * Safety check (确认平安, services/safetyCheck.ts): a guardian asks "Are you safe?",
 * the person answers with their safe codeword (checked on the phone, never sent).
 *
 *   POST /v1/safety-check                 guardian  { personId, windowMinutes?: 5|10|30 }
 *   GET  /v1/safety-check/latest?personId= guardian
 *   POST /v1/safety-check/:id/escalate    guardian  no answer → tell the other guardians
 *   GET  /v1/safety-check/pending         person    checks waiting for my answer
 *   POST /v1/safety-check/:id/respond     person    { outcome: codeword|device|duress|wrong, … }
 *   POST /v1/safety-check/proactive       person    { outcome: codeword|device|unverified|duress, … } "I'm safe"
 *   GET  /v1/safety-check/requests        person    { off: [guardianId] } — guardians whose requests I turned off
 *   PUT  /v1/safety-check/requests        person    { guardianId, allowed } turn one guardian's requests off / on
 *   POST /v1/safety-check/safe-word       person    { change: set|changed|removed } → guardians are told
 *   GET  /v1/safety-check/:id             either (the person never sees the guardian's status)
 */
const router = Router();
router.use(authMiddleware);

type Handler = (req: Request) => Promise<{ status?: number; body: unknown }>;

function handle(label: string, fn: Handler) {
  return async (req: Request, res: Response) => {
    try {
      const { status, body } = await fn(req);
      res.status(status ?? 200).json(body);
    } catch (e) {
      if (e instanceof SafetyCheckError) {
        res.status(e.status).json({ error: e.message, code: e.code, ...e.extra });
        return;
      }
      console.error(`[SafetyCheck] ${label} failed:`, e);
      res.status(500).json({ error: "Safety check failed" });
    }
  };
}

// "I'm safe" sent unprompted: bounded per person. Never for a duress answer, which
// must always go through (and look exactly like a normal one).
const proactiveLimiter = createRateLimiter({ name: "safetyCheckProactive", windowMs: 60 * 60 * 1000, maxRequests: 10 });
const proactiveLimit = (req: Request, res: Response, next: NextFunction) =>
  req.body?.outcome === "duress" ? next() : proactiveLimiter(req, res, next);

router.post("/", handle("create", async (req) => {
  const r = await createSafetyCheck(req.uid!, req.body ?? {});
  return { status: r.created ? 201 : 200, body: r };
}));

router.get("/pending", handle("pending", async (req) => ({ body: { checks: await pendingForPerson(req.uid!) } })));

router.get("/latest", handle("latest", async (req) => ({ body: await latestForGuardian(req.uid!, req.query.personId) })));

router.post("/proactive", proactiveLimit, handle("proactive", async (req) => ({ body: await sendProactiveSafe(req.uid!, req.body ?? {}) })));

// A safe-word change pushes every guardian: bounded, so it can't be used to spam them
const safeWordLimiter = createRateLimiter({ name: "safetyCheckSafeWord", windowMs: 60 * 60 * 1000, maxRequests: 6 });

router.get("/requests", handle("requests", async (req) => ({ body: await requestSettings(req.uid!) })));

router.put("/requests", handle("setRequests", async (req) => ({ body: await setRequestsAllowed(req.uid!, req.body ?? {}) })));

router.post("/safe-word", safeWordLimiter, handle("safeWord", async (req) => ({ body: await reportSafeWordChange(req.uid!, req.body ?? {}) })));

router.get("/:id", handle("get", async (req) => ({ body: await getSafetyCheck(req.uid!, req.params.id) })));

router.post("/:id/respond", handle("respond", async (req) => ({ body: await respondToSafetyCheck(req.uid!, req.params.id, req.body ?? {}) })));

router.post("/:id/escalate", handle("escalate", async (req) => ({ body: await escalateSafetyCheck(req.uid!, req.params.id) })));

export default router;
