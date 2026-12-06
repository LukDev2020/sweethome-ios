import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import { activeAdvisories, currentCountryOf, ADVISORIES } from "../services/advisories";
import { advisoryLang, advisoryView } from "../services/advisoryModel";

/**
 * Travel safety advisories (services/advisories.ts). Read-only for the app: the
 * collection is server-only (Firestore rules default-deny), advisories are added by
 * operators (scripts/add-advisory.js, docs/ops/ADVISORIES.md).
 *
 * Language: ?lang= (app language), else Accept-Language; every translation is in
 * `titles` / `bodies` as well.
 */
const router = Router();
router.use(authMiddleware);
const limit = createRateLimiter(RATE_LIMITS.general);

const langOf = (req: Request) => (typeof req.query.lang === "string" ? req.query.lang : req.get("accept-language") ?? "zh-Hans");

/** GET /v1/advisories?country=XX — active advisories for a country */
router.get("/", limit, async (req: Request, res: Response) => {
  const country = typeof req.query.country === "string" ? req.query.country.trim().toUpperCase() : "";
  if (!/^[A-Z]{2}$/.test(country)) {
    res.status(400).json({ error: "country must be an ISO 3166-1 alpha-2 code" });
    return;
  }
  try {
    res.json({ country, advisories: await activeAdvisories(country, langOf(req)) });
  } catch (error) {
    console.error("[Advisory] list error:", error);
    res.status(500).json({ error: "Failed to load advisories" });
  }
});

/**
 * GET /v1/advisories/current — active advisories for the country the caller's phone
 * last reported from (user_telemetry.currentCountry; `countrySource: "location"`).
 *
 * Only when that is not known yet (no location report since countries were stored,
 * location off), the profile's country (users.countryCode, set at signup from the
 * phone number / client) is used instead, `countrySource: "profile"`. Trade-off: the
 * profile country is where the account was made, not where the phone is — so it is
 * used ONLY for this list on the person's own screen, never for pushes (fan-out and
 * arrival use currentCountry alone). country null = neither is known.
 */
router.get("/current", limit, async (req: Request, res: Response) => {
  try {
    const db = admin.firestore();
    const telemetry = (await db.collection("user_telemetry").doc(req.uid!).get()).data();
    let country = currentCountryOf(telemetry);
    let countrySource: "location" | "profile" | null = country ? "location" : null;
    if (!country) {
      const profileCountry = (await db.collection("users").doc(req.uid!).get()).get("countryCode");
      if (typeof profileCountry === "string" && /^[A-Za-z]{2}$/.test(profileCountry)) {
        country = profileCountry.toUpperCase();
        countrySource = "profile";
      }
    }
    res.json({ country, countrySource, advisories: country ? await activeAdvisories(country, langOf(req)) : [] });
  } catch (error) {
    console.error("[Advisory] current error:", error);
    res.status(500).json({ error: "Failed to load advisories" });
  }
});

/** GET /v1/advisories/:id — one advisory (a tapped push), also once expired (`active` false) */
router.get("/:id", limit, async (req: Request, res: Response) => {
  const id = req.params.id;
  if (!/^[\w-]{1,64}$/.test(id)) {
    res.status(400).json({ error: "invalid id" });
    return;
  }
  try {
    const snap = await admin.firestore().collection(ADVISORIES).doc(id).get();
    const data = snap.data();
    if (!data || data.status === "withdrawn") {
      res.status(404).json({ error: "Advisory not found" });
      return;
    }
    res.json({ advisory: advisoryView(snap.id, data, advisoryLang(langOf(req))) });
  } catch (error) {
    console.error("[Advisory] get error:", error);
    res.status(500).json({ error: "Failed to load advisory" });
  }
});

export default router;
