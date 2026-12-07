import { Router, Request, Response } from "express";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import { isSyntheticUid, readSyntheticInbox } from "../services/synthetic";

const router = Router();
router.use(authMiddleware);

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

/**
 * GET /v1/synthetic/inbox?since=<ISO>&limit=<1..500>
 * The pushes, SMS and calls the backend recorded for the calling bot instead of
 * sending them (services/synthetic.ts), oldest first. Only synthbot-* accounts,
 * only their own items; for anyone else the route does not exist (404).
 */
router.get("/inbox", createRateLimiter(RATE_LIMITS.general), async (req: Request, res: Response) => {
  const uid = req.uid!;
  if (!isSyntheticUid(uid)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  let since: Date | null = null;
  if (req.query.since !== undefined) {
    const ms = typeof req.query.since === "string" ? Date.parse(req.query.since) : NaN;
    if (Number.isNaN(ms)) {
      res.status(400).json({ error: "since must be an ISO 8601 time" });
      return;
    }
    since = new Date(ms);
  }
  const asked = Number(req.query.limit ?? DEFAULT_LIMIT);
  const limit = Number.isInteger(asked) && asked >= 1 ? Math.min(asked, MAX_LIMIT) : DEFAULT_LIMIT;
  try {
    const items = await readSyntheticInbox(uid, since, limit);
    res.json({ userId: uid, items });
  } catch (error) {
    console.error("[Synthetic] inbox read failed:", error);
    res.status(500).json({ error: "Failed to read inbox" });
  }
});

export default router;
