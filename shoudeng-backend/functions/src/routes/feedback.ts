import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";

// MARK: - Settings → Feedback (问题反馈)
//
// What someone writes in the app's feedback form, kept for the team to read in the
// Firebase console (collection `feedback`, newest first by createdAt). Optional: one
// screenshot (JPEG, Storage feedback/{uid}/{id}.jpg, private) and the phone's
// diagnostic log (DiagnosticLog: no locations, no messages). Deleted with the account,
// and part of the account's data export.

const router = Router();
const db = admin.firestore();

export const FEEDBACK_CATEGORIES = ["bug", "idea", "payment", "other"] as const;
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];

export const FEEDBACK_LIMITS = {
  message: 5000,
  /** Diagnostic log text (the app sends the newest lines that fit) */
  diagnostics: 200 * 1024,
  /** Decoded screenshot */
  screenshotBytes: 2 * 1024 * 1024,
  contextField: 100,
} as const;

/** JSON body limit for POST /v1/feedback only (a base64 screenshot + log). Mounted in app.ts. */
export const FEEDBACK_JSON_LIMIT = "4mb";

const CONTEXT_FIELDS = ["appVersion", "os", "device", "language", "role", "screen"] as const;

export type FeedbackInput = {
  category: FeedbackCategory;
  message: string;
  context: Partial<Record<(typeof CONTEXT_FIELDS)[number], string>>;
  diagnostics: string | null;
  screenshot: Buffer | null;
};

/** The body checked and trimmed, or the reason it was refused */
export function parseFeedback(body: unknown): { ok: true; value: FeedbackInput } | { ok: false; error: string; status?: number } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const category = (FEEDBACK_CATEGORIES as readonly string[]).includes(b.category as string)
    ? (b.category as FeedbackCategory) : "other";
  const message = typeof b.message === "string" ? b.message.trim() : "";
  if (!message) return { ok: false, error: "Missing message" };
  if (message.length > FEEDBACK_LIMITS.message) return { ok: false, error: "Message too long" };

  const context: FeedbackInput["context"] = {};
  const c = (b.context && typeof b.context === "object" ? b.context : {}) as Record<string, unknown>;
  for (const key of CONTEXT_FIELDS) {
    if (typeof c[key] === "string") context[key] = (c[key] as string).slice(0, FEEDBACK_LIMITS.contextField);
  }

  // The newest lines are at the end of the log: keep the end when it is too long
  const diagnostics = typeof b.diagnostics === "string" && b.diagnostics.length > 0
    ? b.diagnostics.slice(-FEEDBACK_LIMITS.diagnostics) : null;

  let screenshot: Buffer | null = null;
  if (b.screenshot !== undefined && b.screenshot !== null) {
    if (typeof b.screenshot !== "string") return { ok: false, error: "Bad screenshot" };
    screenshot = Buffer.from(b.screenshot, "base64");
    if (screenshot.length > FEEDBACK_LIMITS.screenshotBytes) {
      return { ok: false, error: "Screenshot too large", status: 413 };
    }
    // A JPEG (what the app sends) starts FF D8 FF
    if (screenshot.length < 3 || screenshot[0] !== 0xff || screenshot[1] !== 0xd8 || screenshot[2] !== 0xff) {
      return { ok: false, error: "Bad screenshot" };
    }
  }
  return { ok: true, value: { category, message, context, diagnostics, screenshot } };
}

/**
 * POST /v1/feedback
 * Body: { category: bug|idea|payment|other, message, context?: {appVersion, os, device,
 * language, role, screen}, diagnostics?: string, screenshot?: base64 JPEG }
 * → 201 { id }
 */
router.post("/", authMiddleware, createRateLimiter(RATE_LIMITS.feedback), async (req: Request, res: Response) => {
  const parsed = parseFeedback(req.body);
  if (!parsed.ok) {
    res.status(parsed.status ?? 400).json({ error: parsed.error });
    return;
  }
  const uid = req.uid!;
  const { category, message, context, diagnostics, screenshot } = parsed.value;
  try {
    const ref = db.collection("feedback").doc();
    let screenshotPath: string | null = null;
    if (screenshot) {
      screenshotPath = `feedback/${uid}/${ref.id}.jpg`;
      await admin.storage().bucket().file(screenshotPath).save(screenshot, { metadata: { contentType: "image/jpeg" } });
    }
    await ref.set({
      userId: uid,
      category,
      message,
      context,
      diagnostics,
      screenshotPath,
      status: "new",
      createdAt: admin.firestore.Timestamp.now(),
    });
    res.status(201).json({ id: ref.id });
  } catch (error) {
    console.error("[Feedback] store error:", error);
    res.status(500).json({ error: "Failed to send feedback" });
  }
});

export default router;
