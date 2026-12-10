import { Request, Response, NextFunction } from "express";

/**
 * Ids that reach Firestore's .doc(): a value Firestore cannot use as a document id
 * ("a/b", "__x__", ".", "..", or very long) made it throw, and the route answered 500
 * ("Failed to …") instead of 400 / 404 — on the public evidence share link too
 * (security run 2026-12-10, SEC-2 / SEC-3 / FL-1). Checked once here, before any route:
 *  - every path segment (route params are path segments) → 404;
 *  - query values whose name ends in "Id" / "id" (personId, userId, …) → 400;
 *  - top-level body fields in BODY_ID_FIELDS → 400.
 * Real ids (Firebase uids, auto ids, bot ids, tokens, codes) never look like these.
 */
const MAX_ID_LENGTH = 512;
const BODY_ID_FIELDS = ["inviteId", "personId", "protectedPersonId", "guardianId", "userId", "tripId", "sosId", "postId", "memberId"];

/** Whether Firestore would refuse this as a document id */
export function isBadDocId(value: string): boolean {
  return value.length > MAX_ID_LENGTH || value.includes("/") || value === "." || value === ".." || /^__.*__$/.test(value);
}

export function idGuard(req: Request, res: Response, next: NextFunction): void {
  for (const raw of req.path.split("/")) {
    if (!raw) continue;
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      continue; // Express answers a malformed escape itself
    }
    if (isBadDocId(segment)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
  }
  for (const [name, value] of Object.entries(req.query)) {
    if (!/id$/i.test(name)) continue;
    const values = Array.isArray(value) ? value : [value];
    if (values.some((v) => typeof v === "string" && isBadDocId(v))) {
      res.status(400).json({ error: `Invalid ${name}` });
      return;
    }
  }
  const body = req.body;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    for (const name of BODY_ID_FIELDS) {
      const v = (body as Record<string, unknown>)[name];
      if (typeof v === "string" && isBadDocId(v)) {
        res.status(400).json({ error: `Invalid ${name}` });
        return;
      }
    }
  }
  next();
}
