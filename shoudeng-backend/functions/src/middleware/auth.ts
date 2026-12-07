import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { getJwtSecret } from "../services/session";
import { touchLastActive } from "../services/presence";
import { isSyntheticUid, syntheticsEnabled } from "../services/synthetic";


// Extend Express Request with authenticated user info
declare global {
  namespace Express {
    interface Request {
      uid?: string;
    }
  }
}

/**
 * Decode a token to extract uid.
 * In emulator mode, decodes JWT payload directly (accepts any JWT shape).
 * In production, verifies the JWT signature and checks token type.
 */
async function decodeToken(token: string): Promise<string> {
  if (process.env.FUNCTIONS_EMULATOR === "true") {
    try {
      const payload = JSON.parse(
        Buffer.from(token.split(".")[1], "base64").toString()
      );
      const uid = payload.uid || payload.user_id || payload.sub;
      if (typeof uid !== "string" || !uid) throw new Error("no uid");
      return uid;
    } catch {
      throw new Error("Invalid token format");
    }
  }
  // Only the algorithm session.ts signs with: a token can't pick its own
  const payload = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] }) as {
    uid?: unknown;
    type?: unknown;
  };
  if (payload.type !== "access") {
    throw new Error("Not an access token");
  }
  if (typeof payload.uid !== "string" || !payload.uid) {
    throw new Error("Token has no user");
  }
  return payload.uid;
}

/**
 * One log line per refused token, without the token or a stack trace. An expired
 * access token is routine (the app refreshes it), so it is logged as info.
 */
function logRefusedToken(error: unknown): void {
  const e = error as { name?: string; message?: string };
  if (e?.name === "TokenExpiredError") {
    console.info("[Auth] Access token expired");
    return;
  }
  console.warn(`[Auth] Token refused: ${e?.name ?? "Error"}: ${e?.message ?? String(error)}`);
}

/**
 * Middleware that verifies JWT access token from Authorization header.
 * Sets req.uid on success.
 */
export async function authMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).json({ error: "Missing or invalid Authorization header" });
    return;
  }

  const token = authHeader.slice("Bearer ".length).trim();

  let uid: string;
  try {
    uid = await decodeToken(token);
  } catch (error) {
    logRefusedToken(error);
    res.status(401).json({ error: "Invalid or expired token" });
    return;
  }
  req.uid = uid;
  // Kill switch for the remote verification bots (synthbot-* only)
  if (isSyntheticUid(uid) && !syntheticsEnabled()) {
    res.status(403).json({ error: "Synthetic accounts are disabled", code: "SYNTHETICS_DISABLED" });
    return;
  }
  // "Who's online" for the family (throttled to once per user per 5 min; awaited so
  // the write finishes while the instance still has CPU, never fails the request)
  await touchLastActive(uid);
  // Outside the try: an error thrown by a later handler is not an auth failure
  next();
}
