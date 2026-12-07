import { Router, Request, Response } from "express";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import {
  verifyAppleReceipt,
  applyTransaction,
  claimSubscription,
  ensureAppAccountToken,
  getSubscription,
  hasPaidAccess,
  handleAppleNotification,
  mapProductToPlan,
  isLifetimeProduct,
  AppleVerificationError,
  VerifiedReceipt,
  PLANS,
} from "../services/payment";
import { householdSummary, seatsInUse, seatsPaidFor } from "../services/household";
import { trialFor } from "../services/trial";
import * as admin from "firebase-admin";
import { SeatConfig, SEAT_CAPS, invalidSeatConfig, productCovers, seatPricing, seatProductFor, seatLevelOf } from "../services/seats";

const router = Router();

/**
 * GET /v1/payment/plans
 * Get available subscription plans. Public endpoint.
 */
router.get("/plans", (_req: Request, res: Response) => {
  const plans = Object.values(PLANS).map((p) => ({
    id: p.id,
    name: p.name,
    prices: p.prices,
    appleProductIds: "appleProductIds" in p ? p.appleProductIds : [],
    // Sold from build 63: per person. Single and Family stay for those who bought them;
    // organisation / community plan: contact us
    soldInApp: p.id === "seats",
    maxGuardians: p.maxGuardians,
    maxProtected: p.maxProtected,
    features: p.features,
  }));
  res.json(plans);
});

/**
 * GET /v1/payment/subscription
 * Get current user's subscription status.
 */
router.get(
  "/subscription",
  authMiddleware,
  async (req: Request, res: Response) => {
    const uid = req.uid!;

    try {
      const sub = await getSubscription(uid);
      // Plan in effect for the family (own or a household's) and its seats
      let household = null;
      let householdKnown = true;
      try {
        household = await householdSummary(uid);
      } catch (error) {
        householdKnown = false;
        console.warn("[Payment] household summary failed:", error);
      }
      // Per person: the seats chosen and what the price level pays for
      // (shown whenever a per-person subscription is active, even beside a lifetime plan)
      let seats = null;
      const subData = (await admin.firestore().collection("subscriptions").doc(uid).get()).data();
      if (subData?.planId === "seats" && hasPaidAccess(subData)) {
        seats = { chosen: subData.seats ?? null, paidFor: seatsPaidFor(subData) };
      }
      // Free trial (services/trial.ts): only on the free plan, by the plan in effect
      // (a family member's paid plan covers this account too). When the family's plan
      // couldn't be read, no trial: never tell someone a family member pays for that it ended.
      let trial = null;
      if (sub.planId === "free" && householdKnown && (household?.planId ?? "free") === "free") {
        try {
          trial = await trialFor(uid, "free");
        } catch (error) {
          console.warn("[Payment] trial failed:", error);
        }
      }
      res.json({ ...sub, household, seats, trial });
    } catch (error) {
      console.error("[Payment] get subscription error:", error);
      res.status(500).json({ error: "Failed to get subscription" });
    }
  }
);

/**
 * GET /v1/payment/seats/pricing
 * Per-person prices, caps and price levels (the app prices seats with these). Public.
 */
router.get("/seats/pricing", (_req: Request, res: Response) => {
  res.json(seatPricing());
});

/**
 * PUT /v1/payment/seats { protected, guardians, dual }
 * The seats a per-person payer pays for: kept when their price level covers them and
 * they aren't fewer than the people already in the family (remove someone first).
 * Response: the seats in effect and the product they'd need next time, if different.
 */
router.put("/seats", authMiddleware, async (req: Request, res: Response) => {
  const uid = req.uid!;
  const problem = invalidSeatConfig(req.body);
  if (problem) {
    res.status(400).json({ error: problem });
    return;
  }
  const seats: SeatConfig = { protected: req.body.protected, guardians: req.body.guardians, dual: req.body.dual };
  try {
    const ref = admin.firestore().collection("subscriptions").doc(uid);
    const data = (await ref.get()).data();
    if (data?.planId !== "seats" || !hasPaidAccess(data)) {
      res.status(409).json({ error: "No per-person plan on this account", code: "NOT_PER_PERSON" });
      return;
    }
    const productId = data.appleProductId as string | undefined;
    if (!productCovers(productId, seats)) {
      const level = seatLevelOf(productId);
      res.status(402).json({
        error: "Your plan doesn't pay for these seats yet",
        code: "SEATS_NOT_PAID",
        productId: seatProductFor(seats, level?.period ?? "monthly"),
      });
      return;
    }
    const inUse = await seatsInUse(uid);
    // At the cap a seat count has no limit, so it covers any number of people
    if (seats.protected < Math.min(inUse.protected, SEAT_CAPS.protected)
        || seats.guardians < Math.min(inUse.guardians, SEAT_CAPS.guardians)) {
      res.status(409).json({
        error: "More people are in the family than these seats", code: "SEATS_IN_USE",
        inUse, inUseProtected: inUse.protected, inUseGuardians: inUse.guardians,
      });
      return;
    }
    await ref.set({ seats: { ...seats, updatedAt: admin.firestore.Timestamp.now() } }, { merge: true });
    res.json({ success: true, seats });
  } catch (error) {
    console.error("[Payment] seats update error:", error);
    res.status(500).json({ error: "Failed to update seats" });
  }
});

/** 409 body when the Apple subscription already unlocks another account. */
const OWNED_ELSEWHERE = {
  error: "This App Store subscription is already linked to another account",
  code: "SUBSCRIPTION_OWNED_BY_OTHER_ACCOUNT",
};

/** At most this many JWS per restore call (one subscription group → normally 1). */
const MAX_RESTORE_TRANSACTIONS = 20;

/**
 * POST /v1/payment/verify-receipt
 * Verify an Apple App Store signed transaction and activate the subscription.
 * Called by the iOS client after a successful StoreKit 2 purchase or renewal.
 */
router.post(
  "/verify-receipt",
  authMiddleware,
  createRateLimiter(RATE_LIMITS.general),
  async (req: Request, res: Response) => {
    const uid = req.uid!;
    const { signedTransaction } = req.body;

    if (!signedTransaction || typeof signedTransaction !== "string") {
      res.status(400).json({ error: "signedTransaction is required" });
      return;
    }

    try {
      await ensureAppAccountToken(uid);
      const result = await verifyAppleReceipt(signedTransaction);

      if (!result.valid || !result.transaction) {
        res.status(result.retryable ? 503 : 400).json({ error: result.error || "Invalid receipt" });
        return;
      }

      // Plan comes only from the signed product ID — never from the client
      const resolvedPlanId = mapProductToPlan(result.productId);
      if (!resolvedPlanId) {
        res.status(400).json({ error: "Unknown product" });
        return;
      }

      const claim = await claimSubscription(uid, result.transaction);
      if (!claim.ok) {
        res.status(409).json(OWNED_ELSEWHERE);
        return;
      }

      await applyTransaction({ userId: uid, transaction: result.transaction, environment: result.environment });

      const sub = await getSubscription(uid);
      res.json({ success: true, subscription: sub });
    } catch (error) {
      console.error("[Payment] verify receipt error:", error);
      res.status(500).json({ error: "Failed to verify receipt" });
    }
  }
);

/**
 * POST /v1/payment/restore
 * Sync the App Store's current entitlements (Transaction.currentEntitlements JWS) to
 * the server. Called by the app at login and after "Restore Purchases".
 */
router.post(
  "/restore",
  authMiddleware,
  createRateLimiter(RATE_LIMITS.general),
  async (req: Request, res: Response) => {
    const uid = req.uid!;
    const { signedTransactions } = req.body;

    if (!signedTransactions || !Array.isArray(signedTransactions)) {
      res.status(400).json({ error: "signedTransactions array is required" });
      return;
    }
    if (signedTransactions.length > MAX_RESTORE_TRANSACTIONS) {
      res.status(400).json({ error: `At most ${MAX_RESTORE_TRANSACTIONS} transactions` });
      return;
    }

    try {
      await ensureAppAccountToken(uid);
      const now = new Date();
      let best: VerifiedReceipt | null = null;
      const lifetimes: VerifiedReceipt[] = [];
      let ownedElsewhere = 0;

      for (const jws of signedTransactions) {
        if (typeof jws !== "string") continue;
        const result = await verifyAppleReceipt(jws);
        if (!result.valid || !result.transaction || !mapProductToPlan(result.productId)) continue;
        // Refunded/revoked transactions and lapsed subscriptions don't restore anything;
        // lifetime purchases have no expiry
        if (result.revocationDate) continue;
        const lifetime = isLifetimeProduct(result.productId);
        if (!lifetime && (!result.expiresDate || result.expiresDate <= now)) continue;
        const claim = await claimSubscription(uid, result.transaction);
        if (!claim.ok) {
          ownedElsewhere++;
          continue;
        }
        if (lifetime) lifetimes.push(result);
        else if (!best || result.expiresDate! > (best.expiresDate as Date)) best = result;
      }

      for (const r of [...lifetimes, ...(best ? [best] : [])]) {
        await applyTransaction({ userId: uid, transaction: r.transaction!, environment: r.environment });
      }
      const restored = !!best || lifetimes.length > 0;
      if (!restored && ownedElsewhere > 0) {
        res.status(409).json(OWNED_ELSEWHERE);
        return;
      }

      const sub = await getSubscription(uid);
      res.json({ success: true, subscription: sub, restored });
    } catch (error) {
      console.error("[Payment] restore error:", error);
      res.status(500).json({ error: "Failed to restore purchases" });
    }
  }
);

/**
 * POST /v1/payment/apple-webhook
 * Apple App Store Server Notification V2 webhook (Production and Sandbox URL).
 * NO authentication — Apple signs the payload with JWS.
 * Non-2xx answers make Apple retry, so verification failures are not acknowledged.
 */
router.post("/apple-webhook", async (req: Request, res: Response) => {
  const { signedPayload } = req.body;

  if (!signedPayload || typeof signedPayload !== "string") {
    res.status(400).json({ error: "signedPayload is required" });
    return;
  }

  try {
    const result = await handleAppleNotification(signedPayload);
    res.json({ success: true, outcome: result.outcome });
  } catch (error) {
    if (error instanceof AppleVerificationError) {
      res.status(error.retryable ? 503 : 401).json({ error: "Notification could not be verified" });
      return;
    }
    console.error("[Payment] webhook error:", error);
    res.status(500).json({ error: "Webhook processing failed" });
  }
});

export default router;
