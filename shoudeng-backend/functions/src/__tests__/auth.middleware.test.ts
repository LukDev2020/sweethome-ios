import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { authMiddleware } from "../middleware/auth";

// The middleware uses this as fallback when JWT_SECRET env var is not set
const TEST_JWT_SECRET = "shoudeng-dev-jwt-secret-do-not-use-in-prod";

function buildReq(headers: Record<string, string> = {}): Request {
  return { headers } as unknown as Request;
}

function buildRes(): Response {
  const res: Partial<Response> = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response;
}

describe("authMiddleware", () => {
  const next: NextFunction = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.FUNCTIONS_EMULATOR;
    delete process.env.JWT_SECRET;
  });

  it("returns 401 when no Authorization header is present", async () => {
    const req = buildReq();
    const res = buildRes();

    await authMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining("Missing") })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 401 when Authorization header does not start with Bearer", async () => {
    const req = buildReq({ authorization: "Basic abc123" });
    const res = buildRes();

    await authMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 401 when the token is invalid", async () => {
    const req = buildReq({ authorization: "Bearer invalid-token" });
    const res = buildRes();

    await authMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining("Invalid") })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 401 when a refresh token is used as access token", async () => {
    const refreshToken = jwt.sign(
      { uid: "user-123", type: "refresh" },
      TEST_JWT_SECRET,
      { expiresIn: "30d" }
    );
    const req = buildReq({ authorization: `Bearer ${refreshToken}` });
    const res = buildRes();

    await authMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("passes through and sets req.uid with a valid access token", async () => {
    const accessToken = jwt.sign(
      { uid: "user-123", type: "access" },
      TEST_JWT_SECRET,
      { expiresIn: "1h" }
    );
    const req = buildReq({ authorization: `Bearer ${accessToken}` });
    const res = buildRes();

    await authMiddleware(req, res, next);

    expect(req.uid).toBe("user-123");
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it("decodes token directly when running in emulator mode", async () => {
    process.env.FUNCTIONS_EMULATOR = "true";

    // Build a simple JWT-shaped token with a uid in the payload
    const payload = Buffer.from(
      JSON.stringify({ uid: "emulator-uid-456" })
    ).toString("base64");
    const fakeJwt = `header.${payload}.signature`;

    const req = buildReq({ authorization: `Bearer ${fakeJwt}` });
    const res = buildRes();

    await authMiddleware(req, res, next);

    expect(req.uid).toBe("emulator-uid-456");
    expect(next).toHaveBeenCalled();
  });

  it("returns 401 for an access token without a uid", async () => {
    const token = jwt.sign({ type: "access" }, TEST_JWT_SECRET, { expiresIn: "1h" });
    const res = buildRes();
    await authMiddleware(buildReq({ authorization: `Bearer ${token}` }), res, next);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("returns 401 in emulator mode when the token carries no uid", async () => {
    process.env.FUNCTIONS_EMULATOR = "true";
    const payload = Buffer.from(JSON.stringify({ name: "x" })).toString("base64");
    const res = buildRes();
    await authMiddleware(buildReq({ authorization: `Bearer h.${payload}.s` }), res, next);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("accepts only HS256: an unsigned (alg none) or HS512 token is refused", async () => {
    const unsigned = jwt.sign({ uid: "user-123", type: "access" }, "", { algorithm: "none" } as jwt.SignOptions);
    const hs512 = jwt.sign({ uid: "user-123", type: "access" }, TEST_JWT_SECRET, { algorithm: "HS512" });
    for (const token of [unsigned, hs512]) {
      const req = buildReq({ authorization: `Bearer ${token}` });
      const res = buildRes();
      await authMiddleware(req, res, next);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(req.uid).toBeUndefined();
    }
    expect(next).not.toHaveBeenCalled();
  });

  it("logs an expired token as one line, without the token or a stack trace", async () => {
    const info = jest.spyOn(console, "info").mockImplementation(() => undefined);
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const expired = jwt.sign({ uid: "user-123", type: "access", exp: Math.floor(Date.now() / 1000) - 60 }, TEST_JWT_SECRET);
      const res = buildRes();
      await authMiddleware(buildReq({ authorization: `Bearer ${expired}` }), res, next);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info.mock.calls[0]).toEqual(["[Auth] Access token expired"]);
      expect(error).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();

      await authMiddleware(buildReq({ authorization: "Bearer not-a-jwt" }), buildRes(), next);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]).toHaveLength(1);
      expect(String(warn.mock.calls[0][0])).not.toContain("not-a-jwt");
      expect(String(warn.mock.calls[0][0])).not.toContain("\n    at ");
    } finally {
      info.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }
  });
});
