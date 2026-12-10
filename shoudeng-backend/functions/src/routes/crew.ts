import { Router, Request, Response } from "express";
import { createHash } from "crypto";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import {
  createCrew, joinCrew, leaveCrew, crewView, setShift, addCaution, respondToCrewSOS, crewAlerts, watchBack, CrewError,
  setPrefs, confirmStillOk,
} from "../services/crew";
import { crewDeparts } from "../services/tripShare";

/**
 * Rider crews (see services/crew.ts).
 *   GET  /v1/crew            my crew, members (location while on shift), caution spots
 *   POST /v1/crew            { name }       create (you become the owner)
 *   POST /v1/crew/join       { code }       join with the invite code
 *   POST /v1/crew/leave
 *   POST /v1/crew/shift      { onShift, plannedEnd?, watcherIds?, graceMinutes?, stillOkEveryMin?, stillOkFromHour?, stillOkToHour? }
 *   POST /v1/crew/shift/ok   "Still OK?" answered
 *   PUT  /v1/crew/prefs      { offShiftAlerts?, alertRadiusKm?, crewPrecision? }
 *   POST /v1/crew/watch-back { memberId }   watch a crew mate who watches you
 *   POST /v1/crew/caution    { latitude, longitude, note?, ttlHours? (2 | 12 | 24) }   "bike tampered with here"
 *   GET  /v1/crew/alerts     open SOS events of crew mates (alerts, kind "sos"), and crew mates'
 *                            "on my way to …" notes shared while on shift (departs, kind "depart";
 *                            a separate list: older apps decode every `alerts` item as an SOS)
 *   POST /v1/crew/respond    { sosEventId, response: going | cant_help }
 */
const router = Router();
router.use(authMiddleware);

function fail(res: Response, error: unknown, what: string) {
  if (error instanceof CrewError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  console.error(`[Crew] ${what} failed:`, error);
  res.status(500).json({ error: `Failed to ${what}` });
}

/** Weak ETag of a JSON body: same crew view → same tag */
export function weakEtag(body: unknown): string {
  return `W/"${createHash("sha1").update(JSON.stringify(body)).digest("base64url")}"`;
}

/** If-None-Match (a list, or *) names this tag; W/ prefixes compare weakly */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const strip = (t: string) => t.trim().replace(/^W\//, "");
  return header.split(",").some((t) => t.trim() === "*" || strip(t) === strip(etag));
}

/**
 * GET /v1/crew. Riders on shift poll this every ~20 s: the answer carries a weak
 * ETag, and a request whose If-None-Match still matches gets 304 with no body.
 */
router.get("/", async (req: Request, res: Response) => {
  try {
    const body = { crew: await crewView(req.uid!) };
    const etag = weakEtag(body);
    res.set("ETag", etag);
    // Per user, and always revalidated (a position may change any second)
    res.set("Cache-Control", "private, no-cache");
    if (etagMatches(req.get("If-None-Match"), etag)) {
      res.status(304).end();
      return;
    }
    res.json(body);
  } catch (e) { fail(res, e, "load crew"); }
});

router.post("/", async (req: Request, res: Response) => {
  try {
    await createCrew(req.uid!, req.body?.name);
    res.status(201).json({ crew: await crewView(req.uid!) });
  } catch (e) { fail(res, e, "create crew"); }
});

router.post("/join", createRateLimiter(RATE_LIMITS.crewJoin), async (req: Request, res: Response) => {
  try {
    await joinCrew(req.uid!, req.body?.code);
    res.json({ crew: await crewView(req.uid!) });
  } catch (e) { fail(res, e, "join crew"); }
});

router.post("/leave", async (req: Request, res: Response) => {
  try { await leaveCrew(req.uid!); res.json({ success: true }); } catch (e) { fail(res, e, "leave crew"); }
});

router.post("/shift", async (req: Request, res: Response) => {
  if (typeof req.body?.onShift !== "boolean") {
    res.status(400).json({ error: "onShift (boolean) is required" });
    return;
  }
  try {
    const { graceMinutes, stillOkEveryMin, stillOkFromHour, stillOkToHour } = req.body;
    await setShift(req.uid!, req.body.onShift, req.body.plannedEnd, new Date(), req.body.watcherIds,
      { graceMinutes, stillOkEveryMin, stillOkFromHour, stillOkToHour });
    res.json({ success: true });
  } catch (e) { fail(res, e, "update shift"); }
});

router.post("/shift/ok", async (req: Request, res: Response) => {
  try { res.json({ success: true, answered: await confirmStillOk(req.uid!) }); } catch (e) { fail(res, e, "confirm"); }
});

router.put("/prefs", async (req: Request, res: Response) => {
  try { res.json({ prefs: await setPrefs(req.uid!, req.body ?? {}) }); } catch (e) { fail(res, e, "save rider settings"); }
});

router.post("/watch-back", async (req: Request, res: Response) => {
  try { await watchBack(req.uid!, req.body?.memberId); res.json({ success: true }); }
  catch (e) { fail(res, e, "watch back"); }
});

router.post("/caution", async (req: Request, res: Response) => {
  try { res.status(201).json({ id: await addCaution(req.uid!, req.body ?? {}) }); }
  catch (e) { fail(res, e, "add caution"); }
});

router.get("/alerts", async (req: Request, res: Response) => {
  try {
    const [alerts, departs] = await Promise.all([crewAlerts(req.uid!), crewDeparts(req.uid!)]);
    res.json({ alerts, departs });
  } catch (e) { fail(res, e, "load crew alerts"); }
});

router.post("/respond", async (req: Request, res: Response) => {
  try { await respondToCrewSOS(req.uid!, req.body?.sosEventId, req.body?.response); res.json({ success: true }); }
  catch (e) { fail(res, e, "respond"); }
});

export default router;
