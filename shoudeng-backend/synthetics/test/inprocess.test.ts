/**
 * The runner against the REAL backend (functions/src/app.ts at the 1.1 code) running
 * in-process on fakeAdmin: sign-in through a custom token, the J0 canary, and a GPX
 * replay at the app's upload cadence through /v1/trip/* with the server's numbers
 * checked against the expected-value calculator. No emulator, no network.
 */
import * as fs from "fs";
import * as path from "path";
import { ApiClient } from "../src/api";
import { loginBot, AuthError } from "../src/auth";
import { resolveEnv } from "../src/env";
import { serverTripSummary, traceExpectations, reportStats, reportStatsProblems, relativeError } from "../src/expected";
import { serverTrackDistance } from "../src/serverTrack";
import { canary } from "../src/journeys/j0-canary";
import { isoInstant } from "../src/journeys/util";
import { parseGpx, replayTrip, resample, virtualClock, BUFFER_FLUSH_SIZE, MAX_POINTS_PER_REQUEST } from "../src/replay";
import { collectingEmitter } from "../src/report";
import { main } from "../src/cli";
import { Backend, FakeIdentityToolkit, fake, seedFleet, startBackend, startIdentityToolkit } from "./helpers/backend";

let backend: Backend;
let idt: FakeIdentityToolkit;

beforeAll(async () => {
  backend = await startBackend();
  idt = await startIdentityToolkit();
});

afterAll(async () => {
  await backend.close();
  await idt.close();
});

beforeEach(() => {
  fake.resetFakeAdmin();
  seedFleet();
  idt.calls.length = 0;
});

/** Emulator target (loopback only) pointed at the in-process app, keyfile signer. */
function testEnv(extra: Record<string, string> = {}) {
  return resolveEnv({ target: "emulator" }, {
    SYNTH_API_BASE: backend.apiBase,
    SYNTH_SIGNER: "keyfile",
    SYNTH_SA_KEY_FILE: idt.keyFile,
    SYNTH_IDENTITY_TOOLKIT_BASE: idt.base,
    SYNTH_FIREBASE_API_KEY: idt.apiKey,
    ...extra,
  });
}

const authDeps = () => ({ apiKey: idt.apiKey });

describe("sign-in (design §4) against the real /v1/auth routes", () => {
  it("custom token → Identity Toolkit → /v1/auth/login → session that the API accepts", async () => {
    const env = testEnv();
    const api = new ApiClient({ baseUrl: env.apiBase });
    const { session, client, timing } = await loginBot("synthbot-sh-person-1", env, api, authDeps());

    expect(timing.path).toBe("custom-token");
    expect(session.userId).toBe("synthbot-sh-person-1");
    expect(idt.calls).toEqual([{ bundleId: "com.shoudeng.app", keyOk: true, uid: "synthbot-sh-person-1" }]);
    const me = await client.me();
    expect(me.status).toBe(200);
    expect(me.body.id).toBe("synthbot-sh-person-1");
    expect(me.body.phone ?? "").toBe(""); // bots never carry a phone number
  });

  it("an unprovisioned bot gets a clear 404 hint, not a crash", async () => {
    const env = testEnv();
    const api = new ApiClient({ baseUrl: env.apiBase });
    await expect(loginBot("synthbot-never-made-1", env, api, authDeps()))
      .rejects.toThrow(/HTTP 404.*synth provision/);
  });

  it("a token signed by another key is refused by Identity Toolkit (and the key never leaks)", async () => {
    const other = await startIdentityToolkit(); // different key pair, same API key check
    try {
      const env = testEnv({ SYNTH_SA_KEY_FILE: other.keyFile });
      const api = new ApiClient({ baseUrl: env.apiBase });
      const err = await loginBot("synthbot-sh-person-1", env, api, authDeps()).catch((e) => e);
      expect(err).toBeInstanceOf(AuthError);
      expect(err.message).toMatch(/signInWithCustomToken HTTP 400: INVALID_CUSTOM_TOKEN/);
      expect(err.message).not.toContain(idt.apiKey);
    } finally {
      await other.close();
    }
  });

  it("refresh rotates the session; a 401 mid-run refreshes once and retries", async () => {
    const env = testEnv();
    const api = new ApiClient({ baseUrl: env.apiBase });
    const { session, client } = await loginBot("synthbot-sh-person-1", env, api, authDeps());
    await session.refresh();
    expect(session.refreshCount).toBe(1);

    // Corrupt the access token: the next call answers 401, the session refreshes, the call repeats
    (session as any).access = "not-a-jwt";
    const me = await client.me();
    expect(me.status).toBe(200);
    expect(me.attempts).toBe(2);
    expect(session.refreshCount).toBe(2);
  });
});

describe("J0 canary", () => {
  it("passes against the real app", async () => {
    const env = testEnv();
    const emit = collectingEmitter();
    const result = await canary.run({ env, api: new ApiClient({ baseUrl: env.apiBase }), emit, authDeps: authDeps() });
    expect(result.failed_steps).toEqual([]);
    expect(result.ok).toBe(true);
    const steps = emit.lines.filter((l: any) => l.step).map((l: any) => [l.step, l.ok]);
    expect(steps).toEqual([["health", true], ["login", true], ["user_me", true], ["refresh", true]]);
    for (const l of emit.lines as any[]) {
      if (l.step) expect(l).toMatchObject({ synthetic: true, journey: "canary", target: "emulator" });
    }
    // No token, key or secret ever reaches a log line
    const text = JSON.stringify(emit.lines);
    expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/);
    expect(text).not.toContain(idt.apiKey);
  });

  it("fails (not throws) when sign-in breaks, and says where", async () => {
    const env = testEnv({ SYNTH_FIREBASE_API_KEY: "wrong-key" });
    const emit = collectingEmitter();
    const result = await canary.run({ env, api: new ApiClient({ baseUrl: env.apiBase }), emit, authDeps: { apiKey: "wrong-key" } });
    expect(result.ok).toBe(false);
    expect(result.failed_steps).toEqual(["login"]);
    const login = emit.lines.find((l: any) => l.step === "login") as any;
    expect(login.error).toMatch(/API key not valid/);
    expect(login.error).not.toContain("wrong-key");
  });

  it("runs from the CLI: JSON lines on stdout, table on stderr, exit 0", async () => {
    let out = "";
    let err = "";
    const code = await main(["run", "canary", "--target", "emulator"], {
      out: (s) => (out += s),
      err: (s) => (err += s),
      env: {
        SYNTH_API_BASE: backend.apiBase,
        SYNTH_SIGNER: "keyfile",
        SYNTH_SA_KEY_FILE: idt.keyFile,
        SYNTH_IDENTITY_TOOLKIT_BASE: idt.base,
        SYNTH_FIREBASE_API_KEY: idt.apiKey,
      },
    });
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    const lines = out.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[lines.length - 1]).toMatchObject({ journey_result: "canary", ok: true });
    expect(err).toMatch(/canary on emulator: PASS/);
    expect(err).toMatch(/health\s+PASS\s+200/);
  });
});

describe("GPX replay through /v1/trip at the app's cadence", () => {
  const trace = parseGpx(fs.readFileSync(path.join(__dirname, "..", "traces", "shanghai-walk-jingan-peoples-square.gpx"), "utf8"));

  it("server summary == expected values for exactly the points sent; guardian sees them; outsider 403", async () => {
    const env = testEnv();
    const api = new ApiClient({ baseUrl: env.apiBase });
    const person = await loginBot("synthbot-sh-person-1", env, api, authDeps());
    const guardian = await loginBot("synthbot-sh-guardian-1", env, api, authDeps());
    const outsider = await loginBot("synthbot-outsider-1", env, api, authDeps());

    // First 6 minutes of the walk (J1 length), noise + drops + jitter on
    const fixes = resample(trace, { seed: 42 }).filter((f) => f.offsetMs < 6 * 60_000);
    const start = await person.client.tripStart();
    expect(start.status).toBe(201);
    const tripId = start.body.tripId;

    const listed = await guardian.client.tripList("synthbot-sh-person-1");
    expect(listed.body.trips[0]).toMatchObject({ id: tripId, status: "recording" });

    const clock = virtualClock(Date.parse(start.body.startTime));
    const seenCounts: number[] = [];
    const result = await replayTrip({
      fixes,
      clock,
      sink: async (points) => {
        const r = await person.client.tripPoints(tripId, points);
        return { ok: r.ok, status: r.status, latencyMs: r.latencyMs };
      },
      onFlush: async () => {
        const g = await guardian.client.tripGet(tripId);
        seenCounts.push(g.body.points.length);
      },
    });

    expect(result.unsent).toBe(0);
    expect(result.sent).toBe(fixes.length);
    for (const f of result.flushes) {
      expect(f.ok).toBe(true);
      expect(f.size).toBeLessThanOrEqual(MAX_POINTS_PER_REQUEST);
    }
    // 1 Hz with ~2 % drops: flushes come from the 30-point rule, every ~30 s
    expect(result.flushes.filter((f) => f.reason === "size").every((f) => f.size === BUFFER_FLUSH_SIZE)).toBe(true);
    // The guardian's view only grows, and ends with everything sent
    expect(seenCounts).toEqual([...seenCounts].sort((a, b) => a - b));
    expect(seenCounts[seenCounts.length - 1]).toBe(fixes.length);

    const detail = await guardian.client.tripGet(tripId);
    expect(detail.body.trip.status).toBe("recording");
    const ts = detail.body.points.map((p) => p.timestamp);
    expect(ts).toEqual([...ts].sort());
    // Same instant; the server stores canonical ISO ("…Z" -> "….000Z")
    expect(isoInstant(ts[ts.length - 1])).toBe(isoInstant(result.sentPoints[result.sentPoints.length - 1].timestamp));
    expect((await outsider.client.tripGet(tripId)).status).toBe(403);

    const end = await person.client.tripEnd(tripId);
    expect(end.status).toBe(200);
    const want = serverTripSummary(result.sentPoints);
    expect(end.body.pointCount).toBe(want.pointCount);
    expect(end.body.totalDistanceMeters).toBe(Math.round(serverTrackDistance(result.sentPoints)));

    // Against the trace itself: correlated GPS noise inflates a walk's length a little
    const ideal = serverTripSummary(resample(trace, { noise: "none", dropRate: 0, speedJitter: 0 })
      .filter((f) => f.offsetMs < 6 * 60_000)
      .map((f) => ({ ...f.point, timestamp: new Date(Date.UTC(2026, 0, 1) + f.offsetMs).toISOString() })));
    expect(relativeError(end.body.totalDistanceMeters, ideal.totalDistanceMeters)).toBeLessThan(0.1);

    const after = await guardian.client.tripGet(tripId);
    expect(after.body.trip).toMatchObject({ status: "completed", primaryTransportMode: "walking" });
    expect(after.body.trip.endTime).toBeTruthy();

    const gpx = await guardian.client.tripExport(tripId);
    expect(gpx.status).toBe(200);
    expect((gpx.text.match(/<trkpt /g) ?? []).length).toBe(fixes.length);

    // The PDF numbers (TripStats) from what the guardian downloaded: finite, sane
    const stats = reportStats(after.body.points);
    expect(reportStatsProblems(stats)).toEqual([]);
    expect(stats.maxSpeed).toBeLessThan(1.3 * 1.2);
    expect(stats.averageSpeed).toBeGreaterThan(0.8);

    // A resent batch after the end is a duplicate (late batches are taken since c1c6a48)
    const late = await person.client.tripPoints(tripId, result.sentPoints.slice(0, 1));
    expect(late.status).toBe(200);
    expect((late.body as any).added).toBe(0);
  });

  it("drive trace with the 90 s tunnel: no points inside, the server still sums the chord", async () => {
    const drive = parseGpx(fs.readFileSync(path.join(__dirname, "..", "traces", "shanghai-drive-xuhui-lujiazui.gpx"), "utf8"));
    const env = testEnv();
    const api = new ApiClient({ baseUrl: env.apiBase });
    const person = await loginBot("synthbot-sh-person-1", env, api, authDeps());
    const fixes = resample(drive, { seed: 7, dropRate: 0 });
    const start = await person.client.tripStart();
    const tripId = start.body.tripId;
    const result = await replayTrip({
      fixes,
      clock: virtualClock(Date.parse(start.body.startTime)),
      sink: async (points) => {
        const r = await person.client.tripPoints(tripId, points);
        return { ok: r.ok, status: r.status };
      },
    });
    // The 90 s tunnel: the timer fires with nothing new, and the next batch is short
    const gaps = fixes.slice(1).map((f, i) => f.offsetMs - fixes[i].offsetMs);
    expect(Math.max(...gaps)).toBeGreaterThanOrEqual(85_000);
    const end = await person.client.tripEnd(tripId);
    expect(end.body.totalDistanceMeters).toBe(Math.round(serverTrackDistance(result.sentPoints)));
    const e = traceExpectations(drive);
    expect(relativeError(end.body.totalDistanceMeters, e.lengthMeters)).toBeLessThan(0.05);
    // Since c1c6a48 the mode comes from distance ÷ moving time (tripTrack.ts trackMode:
    // above 25 km/h is a car), so a city drive is "driving" — no longer "cycling"
    const after = await person.client.tripGet(tripId);
    expect(after.body.trip.primaryTransportMode).toBe("driving");
  });
});
