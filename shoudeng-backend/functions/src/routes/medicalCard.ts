import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import * as crypto from "crypto";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import { guardianAccess } from "../services/access";

const router = Router();
const db = admin.firestore();

// MARK: - Validation

/** Caps on what a card may hold (it is shown on the lock screen and a public link) */
export const CARD_LIMITS = { listItems: 50, item: 200, note: 1000, bloodType: 10 } as const;
/** Share tokens are 32 random bytes in hex (POST /share) */
const SHARE_TOKEN = /^[a-f0-9]{64}$/;

type CardFields = Record<string, unknown>;
class CardError extends Error {}

const text = (max: number) => (v: unknown, key: string): string | null => {
  if (v === null || v === "") return null;
  if (typeof v !== "string" || v.length > max) throw new CardError(`${key} must be text of at most ${max} characters`);
  return v;
};
const strings = (v: unknown, key: string): string[] => {
  if (v === null) return [];
  if (!Array.isArray(v) || v.length > CARD_LIMITS.listItems ||
      v.some((x) => typeof x !== "string" || x.length > CARD_LIMITS.item)) {
    throw new CardError(`${key} must be a list of at most ${CARD_LIMITS.listItems} texts of at most ${CARD_LIMITS.item} characters`);
  }
  return v;
};
/** MedicationItem in the app: { id, name, storageLocation, dosage, isEmergency } — nothing else is kept */
const medicationItems = (v: unknown, key: string) => {
  if (v === null) return [];
  const short = (x: unknown) => typeof x === "string" && x.length <= CARD_LIMITS.item;
  if (!Array.isArray(v) || v.length > CARD_LIMITS.listItems || v.some((m) => !m || typeof m !== "object" ||
      !short(m.id) || !short(m.name) || !short(m.storageLocation) || !short(m.dosage) || typeof m.isEmergency !== "boolean")) {
    throw new CardError(`${key} must be a list of at most ${CARD_LIMITS.listItems} medication items`);
  }
  return v.map((m) => ({ id: m.id, name: m.name, storageLocation: m.storageLocation, dosage: m.dosage, isEmergency: m.isEmergency }));
};
const measure = (max: number) => (v: unknown, key: string): number | null => {
  if (v === null || v === 0) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max) throw new CardError(`${key} must be a number between 0 and ${max}`);
  return v;
};
const flag = (v: unknown, key: string): boolean => {
  if (v === null) return false;
  if (typeof v !== "boolean") throw new CardError(`${key} must be true or false`);
  return v;
};

const CARD_FIELDS: Record<string, (v: unknown, key: string) => unknown> = {
  bloodType: text(CARD_LIMITS.bloodType),
  allergies: strings,
  medications: strings,
  medicationItems,
  conditions: strings,
  insuranceProvider: text(CARD_LIMITS.item),
  insurancePolicyNumber: text(CARD_LIMITS.item),
  emergencyNote: text(CARD_LIMITS.note),
  organDonor: flag,
  weight: measure(1000), // kg
  height: measure(300),  // cm
};

/** What an absent field is saved as when the owner saves the whole card */
const CARD_DEFAULTS: CardFields = {
  bloodType: null, allergies: [], medications: [], medicationItems: [], conditions: [],
  insuranceProvider: null, insurancePolicyNumber: null, emergencyNote: null, organDonor: false, weight: null, height: null,
};

/**
 * The card fields present in the body, checked and normalized (null clears one).
 * Absent fields are left out; throws CardError for a wrong type or size.
 */
export function parseCardFields(body: unknown): CardFields {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const out: CardFields = {};
  for (const [key, parse] of Object.entries(CARD_FIELDS)) {
    if (b[key] !== undefined) out[key] = parse(b[key], key);
  }
  return out;
}

/**
 * PUT /v1/medical-card
 * Save medical card info (blood type, allergies, meds, conditions, insurance, emergency contacts).
 * This is the user's emergency medical profile visible on lock screen.
 */
router.put("/", authMiddleware, async (req: Request, res: Response) => {
  const uid = req.uid!;
  let fields: CardFields;
  try {
    fields = parseCardFields(req.body);
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
    return;
  }

  try {
    // The owner's app sends the whole card (a cleared value is left out of the body)
    await db
      .collection("medical_cards")
      .doc(uid)
      .set(
        {
          userId: uid,
          ...CARD_DEFAULTS,
          ...fields,
          updatedAt: admin.firestore.Timestamp.now(),
        },
        { merge: true }
      );

    res.json({ success: true });
  } catch (error) {
    console.error("[MedicalCard] save error:", error);
    res.status(500).json({ error: "Failed to save medical card" });
  }
});

/**
 * GET /v1/medical-card
 * Get own medical card.
 */
router.get("/", authMiddleware, async (req: Request, res: Response) => {
  const uid = req.uid!;

  try {
    const doc = await db.collection("medical_cards").doc(uid).get();
    if (!doc.exists) {
      res.json(null);
      return;
    }

    const data = doc.data()!;
    res.json({
      bloodType: data.bloodType,
      allergies: data.allergies,
      medications: data.medications,
      medicationItems: data.medicationItems || [],
      conditions: data.conditions,
      insuranceProvider: data.insuranceProvider,
      insurancePolicyNumber: data.insurancePolicyNumber,
      emergencyNote: data.emergencyNote,
      organDonor: data.organDonor,
      weight: data.weight,
      height: data.height,
    });
  } catch (error) {
    console.error("[MedicalCard] get error:", error);
    res.status(500).json({ error: "Failed to get medical card" });
  }
});

/**
 * GET /v1/medical-card/share/:token
 * Public endpoint: access medical card via share token (no auth).
 * For first responders to see critical info without unlocking the phone.
 */
router.get("/share/:token", createRateLimiter(RATE_LIMITS.medicalShare), async (req: Request, res: Response) => {
  const { token } = req.params;
  if (!SHARE_TOKEN.test(token)) {
    res.status(404).json({ error: "Share link not found" });
    return;
  }

  try {
    const shareDoc = await db
      .collection("medical_card_shares")
      .doc(token)
      .get();
    if (!shareDoc.exists) {
      res.status(404).json({ error: "Share link not found" });
      return;
    }

    const shareData = shareDoc.data()!;
    if (shareData.expiresAt.toDate() < new Date()) {
      res.status(410).json({ error: "Share link expired" });
      return;
    }

    const userId = shareData.userId;
    const [cardDoc, userDoc] = await Promise.all([
      db.collection("medical_cards").doc(userId).get(),
      db.collection("users").doc(userId).get(),
    ]);

    if (!cardDoc.exists) {
      res.status(404).json({ error: "Medical card not found" });
      return;
    }

    const card = cardDoc.data()!;
    const user = userDoc.exists ? userDoc.data()! : {};

    // Get emergency contacts
    const contactsDoc = await db
      .collection("emergency_contacts")
      .doc(userId)
      .get();
    const contacts = contactsDoc.exists
      ? contactsDoc.data()!.contacts || []
      : [];

    // Medicines kept in the newer list (medicationItems) used to be missing here: the
    // app's "convert format" moves them out of `medications`. Names join that list too,
    // for a reader that only knows it; where it's kept only for emergency medicines
    // (what the lock screen shows anyway).
    const items = (Array.isArray(card.medicationItems) ? card.medicationItems : [])
      .filter((m: unknown): m is Record<string, unknown> => !!m && typeof m === "object" && typeof (m as Record<string, unknown>).name === "string")
      .map((m: Record<string, unknown>) => ({
        name: String(m.name),
        dosage: typeof m.dosage === "string" ? m.dosage : "",
        isEmergency: m.isEmergency === true,
        storageLocation: m.isEmergency === true && typeof m.storageLocation === "string" ? m.storageLocation : "",
      }));
    const medicationNames = Array.isArray(card.medications) ? [...card.medications] : [];
    for (const m of items) if (!medicationNames.includes(m.name)) medicationNames.push(m.name);

    res.json({
      name: user.displayName || "Unknown",
      bloodType: card.bloodType,
      allergies: card.allergies,
      medications: medicationNames,
      medicationItems: items,
      conditions: card.conditions,
      // No policy number on a public link: a responder needs the insurer, not
      // the number someone could misuse
      insuranceProvider: card.insuranceProvider,
      emergencyNote: card.emergencyNote,
      organDonor: card.organDonor,
      emergencyContacts: contacts.map(
        (c: { name: string; phone: string; relationship: string }) => ({
          name: c.name,
          phone: c.phone,
          relationship: c.relationship,
        })
      ),
    });
  } catch (error) {
    console.error("[MedicalCard] share access error:", error);
    res.status(500).json({ error: "Failed to access shared medical card" });
  }
});

/**
 * POST /v1/medical-card/share
 * Create a share token for the medical card.
 */
router.post("/share", authMiddleware, createRateLimiter(RATE_LIMITS.general), async (req: Request, res: Response) => {
  const uid = req.uid!;

  try {
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000); // 1 year

    // One live link per person: a new link replaces (revokes) the old ones
    const old = await db.collection("medical_card_shares").where("userId", "==", uid).get();
    const batch = db.batch();
    old.docs.forEach((d) => batch.delete(d.ref));
    batch.set(db.collection("medical_card_shares").doc(token), {
      userId: uid,
      createdAt: admin.firestore.Timestamp.now(),
      expiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
    });
    await batch.commit();

    res.json({ token, expiresAt: expiresAt.toISOString() });
  } catch (error) {
    console.error("[MedicalCard] share create error:", error);
    res.status(500).json({ error: "Failed to create share link" });
  }
});

/**
 * DELETE /v1/medical-card/share
 * Revoke my medical-card link(s); the public page stops working at once.
 */
router.delete("/share", authMiddleware, async (req: Request, res: Response) => {
  const uid = req.uid!;
  try {
    const shares = await db.collection("medical_card_shares").where("userId", "==", uid).get();
    const batch = db.batch();
    shares.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    res.json({ success: true, revoked: shares.size });
  } catch (error) {
    console.error("[MedicalCard] share revoke error:", error);
    res.status(500).json({ error: "Failed to revoke the link" });
  }
});

/**
 * GET /v1/medical-card/:userId
 * Guardian reads a protected person's medical card: needs an active link with
 * permissions.canSeeHealth === true (the person's "Health" switch).
 */
router.get("/:userId", authMiddleware, async (req: Request, res: Response) => {
  const guardianId = req.uid!;
  const { userId } = req.params;

  try {
    // An active guardian the person lets see their health (opt-in, default off)
    if (!(await guardianAccess(guardianId, userId)).can("health")) {
      res.status(403).json({ error: "Not authorized to view this medical card" });
      return;
    }

    const doc = await db.collection("medical_cards").doc(userId).get();
    if (!doc.exists) {
      res.json(null);
      return;
    }

    const data = doc.data()!;
    res.json({
      bloodType: data.bloodType,
      allergies: data.allergies,
      medications: data.medications,
      medicationItems: data.medicationItems || [],
      conditions: data.conditions,
      insuranceProvider: data.insuranceProvider,
      insurancePolicyNumber: data.insurancePolicyNumber,
      emergencyNote: data.emergencyNote,
      organDonor: data.organDonor,
      weight: data.weight,
      height: data.height,
    });
  } catch (error) {
    console.error("[MedicalCard] guardian get error:", error);
    res.status(500).json({ error: "Failed to get medical card" });
  }
});

/**
 * PUT /v1/medical-card/:userId
 * Guardian edits a protected person's medical card: needs canSeeHealth === true,
 * as reading does.
 */
router.put("/:userId", authMiddleware, async (req: Request, res: Response) => {
  const guardianId = req.uid!;
  const { userId } = req.params;
  let fields: CardFields;
  try {
    fields = parseCardFields(req.body);
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
    return;
  }

  try {
    // Editing needs the same health permission as reading (lastEditedBy records who)
    if (!(await guardianAccess(guardianId, userId)).can("health")) {
      res.status(403).json({ error: "Not authorized to edit this medical card" });
      return;
    }

    await db
      .collection("medical_cards")
      .doc(userId)
      .set(
        {
          userId: userId,
          // Only what the guardian sent (null clears a field): one that an older
          // app doesn't know about must not be wiped
          ...fields,
          lastEditedBy: guardianId,
          updatedAt: admin.firestore.Timestamp.now(),
        },
        { merge: true }
      );

    res.json({ success: true });
  } catch (error) {
    console.error("[MedicalCard] guardian save error:", error);
    res.status(500).json({ error: "Failed to save medical card" });
  }
});

export default router;
