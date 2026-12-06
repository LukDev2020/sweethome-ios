import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import {
  CHECKED_ON, ConsularMission, DIRECTORY, EmergencyLine, GLOBAL_HOTLINE,
} from "../data/consularDirectory";

const router = Router();
const db = admin.firestore();

// Consulate data: built from the generated directory (docs/data/emergency-numbers.json →
// src/data/consularDirectory.ts, same JSON as the iOS app). Numbers are consular
// protection lines (领事保护与协助) read on the missions' official pages; `emergency` is
// the ambulance-first number, same as getEmergencyNumber() and the iOS table.
export interface ConsulateCountry {
  name: string;
  flag: string;
  emergency: string;
  police: string;
  ambulance: string;
  embassy: string;
  /** Consulates and consular offices (`city` is the Chinese name, kept for API compatibility). */
  consulates: ({ city: string; phone: string } & Omit<ConsularMission, "cityZh">)[];
  emergencyNumbers: EmergencyLine[];
  emergencyVerified: boolean;
  missions: ConsularMission[];
  checkedOn: string;
}

const zhRegion = (() => {
  try {
    return new Intl.DisplayNames(["zh-Hans"], { type: "region" });
  } catch {
    return null;
  }
})();

function flagOf(code: string): string {
  return String.fromCodePoint(...[...code].map((c) => 127397 + c.charCodeAt(0)));
}

function lineFor(lines: EmergencyLine[], keys: string[]): string | undefined {
  return lines.find((l) => keys.includes(l.key))?.number;
}

export const CONSULATE_DATA: Record<string, ConsulateCountry> = Object.fromEntries(
  Object.entries(DIRECTORY)
    .filter(([, d]) => d.missions.length > 0)
    .map(([code, d]) => {
      const lines = d.emergency.lines;
      const primary = lines[0]?.number ?? "112";
      const embassy = d.missions.find((m) => m.kind === "embassy") ?? d.missions[0];
      const entry: ConsulateCountry = {
        name: zhRegion?.of(code) ?? code,
        flag: flagOf(code),
        emergency: primary,
        police: lineFor(lines, ["police", "ambulancePolice", "all"]) ?? primary,
        ambulance: lineFor(lines, ["ambulance", "ambulanceFire", "ambulancePolice", "all"]) ?? primary,
        embassy: embassy.protectionPhone ?? embassy.generalPhone ?? GLOBAL_HOTLINE.primary,
        consulates: d.missions
          .filter((m) => m !== embassy)
          .map(({ cityZh, ...m }) => ({
            city: cityZh,
            phone: m.protectionPhone ?? m.generalPhone ?? GLOBAL_HOTLINE.primary,
            ...m,
          })),
        emergencyNumbers: lines,
        emergencyVerified: d.emergency.verified,
        missions: d.missions,
        checkedOn: CHECKED_ON,
      };
      return [code, entry];
    })
);

/**
 * GET /v1/consulate
 * List all countries with consulate data.
 */
router.get("/", (_req: Request, res: Response) => {
  const list = Object.entries(CONSULATE_DATA).map(([code, data]) => ({
    countryCode: code,
    name: data.name,
    flag: data.flag,
    emergency: data.emergency,
    police: data.police,
    ambulance: data.ambulance,
    embassy: data.embassy,
    consulates: data.consulates,
  }));
  res.json(list);
});

/**
 * GET /v1/consulate/:countryCode
 * Get consulate info for a specific country.
 */
router.get("/:countryCode", (req: Request, res: Response) => {
  const code = req.params.countryCode.toUpperCase();
  const data = CONSULATE_DATA[code];
  if (!data) {
    res.status(404).json({ error: "Country not found" });
    return;
  }
  res.json({
    countryCode: code,
    ...data,
  });
});

/**
 * GET /v1/consulate/selected/me
 * Get user's selected (pinned) hotline.
 */
router.get(
  "/selected/me",
  authMiddleware,
  async (req: Request, res: Response) => {
    const uid = req.uid!;
    try {
      const doc = await db.collection("selected_hotlines").doc(uid).get();
      if (!doc.exists) {
        res.json(null);
        return;
      }
      res.json(doc.data());
    } catch (error) {
      console.error("[Consulate] get selected error:", error);
      res.status(500).json({ error: "Failed to get selected hotline" });
    }
  }
);

/**
 * PUT /v1/consulate/selected
 * Save user's selected hotline — shown persistently on home screen.
 */
router.put(
  "/selected",
  authMiddleware,
  async (req: Request, res: Response) => {
    const uid = req.uid!;
    const { countryCode, countryName, flag, emergency, embassy, selectedPhone, selectedLabel } =
      req.body;

    if (!countryCode) {
      res.status(400).json({ error: "countryCode is required" });
      return;
    }

    try {
      await db
        .collection("selected_hotlines")
        .doc(uid)
        .set(
          {
            userId: uid,
            countryCode,
            countryName: countryName || null,
            flag: flag || null,
            emergency: emergency || null,
            embassy: embassy || null,
            selectedPhone: selectedPhone || null,
            selectedLabel: selectedLabel || null,
            updatedAt: admin.firestore.Timestamp.now(),
          },
          { merge: true }
        );
      res.json({ success: true });
    } catch (error) {
      console.error("[Consulate] save selected error:", error);
      res.status(500).json({ error: "Failed to save selected hotline" });
    }
  }
);

/**
 * DELETE /v1/consulate/selected
 * Remove user's selected hotline.
 */
router.delete(
  "/selected",
  authMiddleware,
  async (req: Request, res: Response) => {
    const uid = req.uid!;
    try {
      await db.collection("selected_hotlines").doc(uid).delete();
      res.json({ success: true });
    } catch (error) {
      console.error("[Consulate] delete selected error:", error);
      res.status(500).json({ error: "Failed to remove selected hotline" });
    }
  }
);

export default router;
