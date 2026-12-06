/**
 * Security / safety e2e: the new backend modules end to end, in the Firebase emulators.
 *
 *   P  (Mei)       the person (protected)
 *   G1             guardian, accepted link, canHearEmergencyAudio = true
 *   G2             guardian, accepted link, emergency audio off (default)
 *   S              stranger, linked to nobody
 *   A, J, O        travellers for advisories: A arrives in TH later, J is in JP,
 *                  O is in TH with advisory alerts turned off
 *
 * Covers: emergency recordings (encrypted chunks, playback + decrypt from the Storage
 * emulator, tenancy, delete during an SOS, purge, video parts, access log, rate
 * limit, revoking audio), ending an SOS (biometric / duress / guardian / end-failed,
 * account delete during an SOS, the person's own timeline and export), safety checks
 * (codeword, duress, wrong ×3, timeout job, limits, escalation, turned off,
 * unverified, recent safe word), travel advisories (operator ingestion, fan-out,
 * arrival, backstop) and the consulate directory.
 *
 * How it runs: the real Express `app` (src/app.ts, exact production middleware) on a
 * local port, over HTTP with supertest, against the Firestore / Auth / Storage
 * emulators. In-process rather than the functions emulator so the scheduled jobs and
 * queue handlers (recordings purge, safety-check deadlines, advisory fan-out and
 * backstop) can be invoked directly on the same data, and so pushes can be captured.
 *
 * Nothing leaves the machine:
 *  - project id is a `demo-*` one (SEC_E2E_PROJECT, default demo-shoudeng-sec): the
 *    emulators never talk to Google for it, and it is NOT the functions emulator's
 *    project, so its Firestore triggers don't fire on this suite's writes;
 *  - APNs: a capturing transport (__setApnsTransportForTests) with a throwaway key;
 *  - Twilio SMS / voice: throwing fakes (asserted never called);
 *  - Google reverse geocoding: the geocode cache cells are seeded (with the country)
 *    and global fetch refuses any non-local host (asserted never attempted);
 *  - signed playback links are signed locally with a throwaway service-account key
 *    and point at the Storage emulator.
 * The suite wipes its own demo project's Firestore / Auth data first.
 *
 * Run (emulators up: firestore 8080, auth 9099, storage 9199):
 *   firebase emulators:start --only functions,firestore,auth,storage --project demo-shoudeng-e2e
 *   npm run test:e2e            # this file matches --testPathPattern e2e-bots
 * Override hosts with FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST /
 * FIREBASE_STORAGE_EMULATOR_HOST.
 */
import request from "supertest";
import * as admin from "firebase-admin";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import type * as httpsTypes from "https";
import * as os from "os";
import * as path from "path";

// ---------------------------------------------------------------------------
// Environment (restored in afterAll: --runInBand shares process.env between suites)
// ---------------------------------------------------------------------------

const PROJECT = process.env.SEC_E2E_PROJECT || "demo-shoudeng-sec";
if (!PROJECT.startsWith("demo-")) throw new Error(`e2e-bots-security only runs against a demo-* project, not ${PROJECT}`);
const BUCKET = `${PROJECT}.appspot.com`;

const ENV_KEYS = [
  "FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST", "FIREBASE_STORAGE_EMULATOR_HOST", "STORAGE_EMULATOR_HOST",
  "FUNCTIONS_EMULATOR", "GOOGLE_APPLICATION_CREDENTIALS", "APNS_AUTH_KEY", "APNS_KEY_ID", "GOOGLE_MAPS_API_KEY",
  "SOS_TASKS_INLINE", "GCLOUD_PROJECT",
];
const savedEnv: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

process.env.FIRESTORE_EMULATOR_HOST ||= "127.0.0.1:8080";
process.env.FIREBASE_AUTH_EMULATOR_HOST ||= "127.0.0.1:9099";
process.env.FIREBASE_STORAGE_EMULATOR_HOST ||= "127.0.0.1:9199";
// Emulator mode: unsigned test tokens, Cloud Tasks run inline; with a demo-* project
// BigQuery is a no-op client (services/bigqueryClient.ts isOfflineEmulator)
process.env.FUNCTIONS_EMULATOR = "true";
process.env.GCLOUD_PROJECT = PROJECT;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
// A throwaway APNs key: pushes are signed, then captured by the fake transport below
const apnsKey = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
process.env.APNS_AUTH_KEY = apnsKey;
process.env.APNS_KEY_ID = "E2ESECKEY1";
// Any value: every geocode this suite needs is answered by a seeded cache cell
process.env.GOOGLE_MAPS_API_KEY = "e2e-no-network";

const FS_HOST = process.env.FIRESTORE_EMULATOR_HOST!;
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST!;
const STORAGE_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST!;

// Throwaway service account: signs playback links locally (no IAM call)
const saKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
admin.initializeApp({
  projectId: PROJECT,
  storageBucket: BUCKET,
  credential: admin.credential.cert({ projectId: PROJECT, clientEmail: `e2e@${PROJECT}.iam.gserviceaccount.com`, privateKey: saKey }),
});
const db = admin.firestore();
const bucket = () => admin.storage().bucket();

// Outbound guard: only the emulators (and the local app) may be fetched
const realFetch = globalThis.fetch;
const blockedHosts: string[] = [];
const LOCAL = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : (input as { url: string }).url;
  const host = new URL(href).hostname;
  if (!LOCAL.has(host)) {
    blockedHosts.push(host);
    throw new Error(`e2e-bots-security: outbound request to ${host} blocked`);
  }
  return realFetch(input, init);
}) as typeof fetch;

// …and the same for every Node http(s) client (gaxios / node-fetch: BigQuery, Google APIs)
// The module objects themselves (an `import * as` namespace has read-only getters)
/* eslint-disable @typescript-eslint/no-var-requires */
const httpModule: typeof http = require("http");
const https: typeof httpsTypes = require("https");
/* eslint-enable @typescript-eslint/no-var-requires */
type RequestFn = typeof https.request;
const realRequest = { http: httpModule.request, https: https.request, httpGet: httpModule.get, httpsGet: https.get };
function hostOf(args: unknown[]): string {
  const a = args[0];
  if (typeof a === "string") return new URL(a).hostname;
  if (a instanceof URL) return a.hostname;
  const o = (a ?? {}) as { hostname?: string; host?: string };
  return (o.hostname ?? o.host ?? "localhost").replace(/:\d+$/, "");
}
function guarded(real: RequestFn): RequestFn {
  return function (this: unknown, ...args: unknown[]) {
    const host = hostOf(args);
    if (!LOCAL.has(host)) {
      blockedHosts.push(host);
      throw new Error(`e2e-bots-security: outbound request to ${host} blocked`);
    }
    return (real as (...x: unknown[]) => http.ClientRequest).apply(this, args);
  } as RequestFn;
}
Object.assign(httpModule, { request: guarded(realRequest.http), get: guarded(realRequest.httpGet) });
Object.assign(https, { request: guarded(realRequest.https), get: guarded(realRequest.httpsGet) });

/* eslint-disable @typescript-eslint/no-var-requires */
const { app } = require("../app");
const apns = require("../services/apns");
const sms = require("../services/sms");
const twilio = require("../services/twilio");
const { purgeDeletedRecordings } = require("../scheduled/recordingsPurge");
const { runSafetyDeadlineChecks } = require("../scheduled/safetyChecks");
const advisories = require("../services/advisories");
const { ingestAdvisories, ManualFileSource } = require("../services/advisorySources");
const { geocodeCellKey } = require("../services/geocoding");
const { advanceEscalation } = require("../services/escalation");
/* eslint-enable @typescript-eslint/no-var-requires */

// ---------------------------------------------------------------------------
// Captured deliveries
// ---------------------------------------------------------------------------

type Bot = { uid: string; name: string; phone: string; role: "guardian" | "protected" };
const bot = (id: string, name: string, phone: string, role: Bot["role"]): Bot => ({ uid: `sec-${id}`, name, phone, role });

const P = bot("p", "Mei", "+8613700000101", "protected");
const G1 = bot("g1", "Guardian One", "+14165550101", "guardian");
const G2 = bot("g2", "Guardian Two", "+14165550102", "guardian");
const S = bot("s", "Stranger", "+15550000199", "protected");
const A = bot("a", "Arrival", "+8613700000102", "protected");
const J = bot("j", "Tokyo", "+819000000103", "protected");
const O = bot("o", "OptOut", "+8613700000104", "protected");
const ALL = [P, G1, G2, S, A, J, O];

const tokenOf = (b: Bot) => crypto.createHash("sha256").update(`apns:${b.uid}`).digest("hex");
const uidByToken = new Map(ALL.map((b) => [tokenOf(b), b.uid]));

interface Push { uid: string; payload: Record<string, any> }
const pushes: Push[] = [];
apns.__setApnsTransportForTests(async (req: { path: string; body: string }) => {
  const token = req.path.split("/").pop()!;
  pushes.push({ uid: uidByToken.get(token) ?? `unknown:${token}`, payload: JSON.parse(req.body) });
  return { status: 200, headers: { "apns-id": crypto.randomUUID() }, body: "" };
});
const pushesTo = (b: Bot, pred: (p: Record<string, any>) => boolean = () => true) =>
  pushes.filter((x) => x.uid === b.uid && pred(x.payload));

const twilioCalls: string[] = [];
const refuse = (what: string) => async () => {
  twilioCalls.push(what);
  throw new Error(`e2e-bots-security: ${what} must not be called`);
};
const fakeTwilio = () => {
  const calls = Object.assign(() => ({ update: refuse("calls(sid).update"), fetch: refuse("calls(sid).fetch") }), { create: refuse("calls.create") });
  return { messages: { create: refuse("messages.create") }, calls, lookups: { v2: { phoneNumbers: () => ({ fetch: refuse("lookups") }) } } };
};
sms.__setSmsClientForTests(fakeTwilio());
twilio.__setTwilioClientForTests(fakeTwilio());

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

let server: http.Server;
function b64(o: unknown) { return Buffer.from(JSON.stringify(o)).toString("base64url"); }
const idToken = (b: Bot) => `${b64({ alg: "none", typ: "JWT" })}.${b64({ uid: b.uid, user_id: b.uid, phone_number: b.phone, sub: b.uid })}.sig`;
const accessToken = (b: Bot) => `${b64({ alg: "none", typ: "JWT" })}.${b64({ uid: b.uid, type: "access", exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
function as(b: Bot) {
  const auth = (r: request.Test) => r.set("Authorization", `Bearer ${accessToken(b)}`);
  return {
    get: (p: string) => auth(request(server).get(p)),
    post: (p: string) => auth(request(server).post(p)),
    put: (p: string) => auth(request(server).put(p)),
    delete: (p: string) => auth(request(server).delete(p)),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const doc = async (p: string) => (await db.doc(p).get()).data();
async function waitFor<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  let last = await read();
  while (!ok(last) && Date.now() < end) {
    await sleep(200);
    last = await read();
  }
  return last;
}
const ms = (v: unknown) => (v as admin.firestore.Timestamp | null | undefined)?.toMillis?.() ?? null;

async function link(g: Bot, p: Bot) {
  const invite = await as(g).post("/v1/invite/create").send({ role: "guardian" });
  expect(invite.status).toBe(201);
  const r = await as(p).post("/v1/invite/accept").send({ code: invite.body.code });
  expect(r.status).toBe(200);
}

async function triggerSOS(b: Bot): Promise<string> {
  const r = await as(b).post("/v1/sos/trigger").send({ protectedPersonId: b.uid, triggerMethod: "longPress", latitude: 31.23, longitude: 121.47, batteryLevel: 80 });
  expect(r.status).toBe(201);
  return r.body.sosEventId;
}

// AES-256-GCM as the phone seals a chunk: nonce ‖ ciphertext ‖ tag, AAD "rec:<id>:<seq>"
function seal(key: Buffer, recId: string, seq: number, plain: Buffer): Buffer {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, nonce);
  c.setAAD(Buffer.from(`rec:${recId}:${seq}`));
  return Buffer.concat([nonce, c.update(plain), c.final(), c.getAuthTag()]);
}
function unseal(key: Buffer, recId: string, seq: number, sealed: Buffer): Buffer {
  const d = crypto.createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
  d.setAAD(Buffer.from(`rec:${recId}:${seq}`));
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([d.update(sealed.subarray(12, sealed.length - 16)), d.final()]);
}
const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

jest.setTimeout(60_000);

/** P's video recording (R9), still there for later sections */
let keptRecordingId = "";

beforeAll(async () => {
  // Fresh demo project (this suite's own namespace in the emulators)
  const wipeFs = await realFetch(`http://${FS_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: "DELETE" });
  expect(wipeFs.ok).toBe(true);
  await realFetch(`http://${AUTH_HOST}/emulator/v1/projects/${PROJECT}/accounts`, { method: "DELETE" }).catch(() => undefined);
  await bucket().deleteFiles({ prefix: "recordings/" }).catch(() => undefined);
  server = app.listen(0);

  for (const b of ALL) {
    const r = await request(server).post("/v1/auth/signup").send({ idToken: idToken(b), displayName: b.name, role: b.role });
    expect(r.status).toBe(201);
    const t = await as(b).post("/v1/device/token").send({ token: tokenOf(b), platform: "ios", environment: "production" });
    expect(t.status).toBe(200);
  }
  // G1 pays for Family, so a second guardian can join P's household (free = one)
  const now = Date.now();
  await db.collection("subscriptions").doc(G1.uid).set({
    userId: G1.uid, planId: "family", status: "active", autoRenew: true,
    appleOriginalTransactionId: null, appleProductId: null, cancelledAt: null,
    currentPeriodStart: admin.firestore.Timestamp.fromMillis(now - 86_400_000),
    currentPeriodEnd: admin.firestore.Timestamp.fromMillis(now + 30 * 86_400_000),
    createdAt: admin.firestore.Timestamp.fromMillis(now),
  });
  await link(G1, P);
  await link(G2, P);
  const perm = await as(P).put(`/v1/protected/guardians/${G1.uid}/permissions`).send({ canHearEmergencyAudio: true });
  expect(perm.status).toBe(200);
}, 120_000);

afterAll(async () => {
  await new Promise((r) => server?.close(r));
  apns.__setApnsTransportForTests(null);
  apns.__resetApnsForTests?.();
  globalThis.fetch = realFetch;
  Object.assign(httpModule, { request: realRequest.http, get: realRequest.httpGet });
  Object.assign(https, { request: realRequest.https, get: realRequest.httpsGet });
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await Promise.all(admin.apps.map((a) => a?.delete()));
});

// ---------------------------------------------------------------------------
describe("R: emergency recordings", () => {
  const recId = crypto.randomUUID();
  const key = crypto.randomBytes(32);
  const plain = [0, 1, 2].map((i) => Buffer.from(`chunk ${i} `.repeat(200 + i)));
  const sealed = plain.map((p, i) => seal(key, recId, i, p));
  const videoId = crypto.randomUUID();
  const videoKey = crypto.randomBytes(32);
  const segment0 = crypto.randomBytes(3000);
  const segment1 = crypto.randomBytes(1200);
  let sosId = "";

  it("R1 P starts an audio recording; the same start again is 200, someone else's key on that id is 409", async () => {
    const body = { recordingId: recId, key: key.toString("base64"), startedAt: new Date().toISOString(), trigger: "manual" };
    expect((await as(P).post("/v1/recordings").send(body)).status).toBe(201);
    expect((await as(P).post("/v1/recordings").send(body)).status).toBe(200);
    expect((await as(S).post("/v1/recordings").send({ ...body, key: crypto.randomBytes(32).toString("base64") })).status).toBe(409);
    const rec = await doc(`emergency_recordings/${recId}`);
    expect(rec).toMatchObject({ ownerId: P.uid, kind: "audio", status: "recording", chunkCount: 0, key: key.toString("base64") });
  });

  it("R2 three encrypted chunks upload (sha256 checked); a duplicate is idempotent; a guardian can't upload", async () => {
    for (const [seq, data] of sealed.entries()) {
      const r = await as(P).post(`/v1/recordings/${recId}/chunks`).send({ seq, durationMs: 10_000, data: data.toString("base64"), sha256: sha256(data) });
      expect(r.status).toBe(201);
    }
    const dup = await as(P).post(`/v1/recordings/${recId}/chunks`).send({ seq: 1, durationMs: 10_000, data: sealed[1].toString("base64"), sha256: sha256(sealed[1]) });
    expect(dup.status).toBe(200);
    expect(dup.body.duplicate).toBe(true);
    const badSha = await as(P).post(`/v1/recordings/${recId}/chunks`).send({ seq: 3, durationMs: 10_000, data: sealed[0].toString("base64"), sha256: "0".repeat(64) });
    expect(badSha.status).toBe(400);
    const g1 = await as(G1).post(`/v1/recordings/${recId}/chunks`).send({ seq: 3, durationMs: 10_000, data: sealed[0].toString("base64") });
    expect(g1.status).toBe(403);

    const rec = await doc(`emergency_recordings/${recId}`);
    expect(rec).toMatchObject({ chunkCount: 3, durationMs: 30_000, bytes: sealed.reduce((n, b) => n + b.length, 0) });
    const chunks = await db.collection(`emergency_recordings/${recId}/audio_chunks`).orderBy("seq").get();
    expect(chunks.docs.map((d) => d.data().sha256)).toEqual(sealed.map(sha256));
    const [files] = await bucket().getFiles({ prefix: `recordings/${P.uid}/${recId}/` });
    expect(files.map((f) => f.name).sort()).toEqual([0, 1, 2].map((s) => `recordings/${P.uid}/${recId}/00000${s}.enc`));
    const [stored] = await bucket().file(`recordings/${P.uid}/${recId}/000001.enc`).download();
    expect(sha256(stored)).toBe(sha256(sealed[1]));
  });

  it("R3 finish", async () => {
    expect((await as(P).post(`/v1/recordings/${recId}/finish`).send({ endedAt: new Date().toISOString() })).status).toBe(200);
    expect((await doc(`emergency_recordings/${recId}`))?.status).toBe("finished");
  });

  it("R4 G1 (audio allowed) lists it without the key, plays it: key + signed links that decrypt", async () => {
    const list = await as(G1).get(`/v1/recordings?personId=${P.uid}`);
    expect(list.status).toBe(200);
    const item = list.body.recordings.find((r: any) => r.id === recId);
    expect(item).toMatchObject({ ownerId: P.uid, kind: "audio", status: "finished", chunkCount: 3 });
    expect(JSON.stringify(list.body)).not.toContain(key.toString("base64"));
    expect(item.playedBy).toBeUndefined();

    const play = await as(G1).get(`/v1/recordings/${recId}/playback`);
    expect(play.status).toBe(200);
    expect(play.headers["cache-control"]).toBe("no-store");
    expect(play.body.key).toBe(key.toString("base64"));
    expect(play.body.chunks.map((c: any) => c.seq)).toEqual([0, 1, 2]);
    for (const c of play.body.chunks) {
      expect(new URL(c.url).host).toBe(new URL(`http://${STORAGE_HOST}`).host);
      const res = await realFetch(c.url);
      expect(res.status).toBe(200);
      const bytes = Buffer.from(await res.arrayBuffer());
      expect(sha256(bytes)).toBe(c.sha256);
      expect(unseal(Buffer.from(play.body.key, "base64"), recId, c.seq, bytes).equals(plain[c.seq])).toBe(true);
    }
    // A chunk can't be moved to another position (AAD binds the seq)
    const res1 = Buffer.from(await (await realFetch(play.body.chunks[1].url)).arrayBuffer());
    expect(() => unseal(key, recId, 2, res1)).toThrow();
  });

  it("R5 access log: G1's plays are logged, counted once within 10 minutes; P's list says who played it", async () => {
    expect((await as(G1).get(`/v1/recordings/${recId}/playback`)).status).toBe(200);
    expect((await as(P).get(`/v1/recordings/${recId}/playback`)).status).toBe(200); // owner: not logged
    const log = await db.collection(`emergency_recordings/${recId}/access_log`).get();
    expect(log.docs.map((d) => d.data().uid)).toEqual([G1.uid, G1.uid]);
    expect(log.docs.map((d) => d.data().counted).sort()).toEqual([false, true]);
    expect((await doc(`emergency_recordings/${recId}`))?.plays?.[G1.uid]?.count).toBe(1);
    const mine = await as(P).get("/v1/recordings");
    expect(mine.body.recordings.find((r: any) => r.id === recId).playedBy).toEqual([
      expect.objectContaining({ name: G1.name, count: 1 }),
    ]);
  });

  it("R6 G2 (audio off) and the stranger get 403; nobody but P can delete", async () => {
    expect((await as(G2).get(`/v1/recordings?personId=${P.uid}`)).status).toBe(403);
    expect((await as(G2).get(`/v1/recordings/${recId}/playback`)).status).toBe(403);
    expect((await as(S).get(`/v1/recordings?personId=${P.uid}`)).status).toBe(403);
    expect((await as(S).get(`/v1/recordings/${recId}/playback`)).status).toBe(403);
    expect((await as(S).delete(`/v1/recordings/${recId}`)).status).toBe(403);
    expect((await as(G1).delete(`/v1/recordings/${recId}`)).status).toBe(403);
    expect((await doc(`emergency_recordings/${recId}`))?.deletedAt).toBeUndefined();
  });

  it("R7 P can't delete while an SOS is on (409 sos_active); after it is resolved the delete hides it at once", async () => {
    sosId = await triggerSOS(P);
    const refused = await as(P).delete(`/v1/recordings/${recId}`);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("sos_active");
    expect((await doc(`emergency_recordings/${recId}`))?.deletedAt).toBeUndefined();

    const end = await as(P).post("/v1/sos/resolve").send({ sosEventId: sosId, resolution: "protectedCancelled", endedVia: "biometric" });
    expect(end.status).toBe(200);
    const before = pushesTo(G1, (p) => p.action === "recording_deleted").length;
    const t0 = Date.now();
    const del = await as(P).delete(`/v1/recordings/${recId}`);
    expect(del.status).toBe(200);
    const rec = await doc(`emergency_recordings/${recId}`);
    expect(ms(rec?.deletedAt)).toBeGreaterThanOrEqual(t0 - 5_000);
    expect(ms(rec?.purgeAfter)! - ms(rec?.deletedAt)!).toBe(24 * 60 * 60 * 1000);
    expect(ms(rec?.expireAt)!).toBeLessThanOrEqual(t0 + 48 * 60 * 60 * 1000 + 10_000);

    expect((await as(P).get("/v1/recordings")).body.recordings.map((r: any) => r.id)).not.toContain(recId);
    expect((await as(G1).get(`/v1/recordings?personId=${P.uid}`)).body.recordings.map((r: any) => r.id)).not.toContain(recId);
    expect((await as(G1).get(`/v1/recordings/${recId}/playback`)).status).toBe(404);
    // Deleting again is a no-op; the guardian who could play it was told, G2 (no audio) wasn't
    expect((await as(P).delete(`/v1/recordings/${recId}`)).status).toBe(200);
    expect(pushesTo(G1, (p) => p.action === "recording_deleted").length).toBe(before + 1);
    expect(pushesTo(G2, (p) => p.action === "recording_deleted")).toHaveLength(0);
  });

  it("R8 the purge job erases it only after the grace period: Storage objects, chunks, key, access log", async () => {
    expect((await purgeDeletedRecordings(Date.now())).purged).toBe(0);
    expect(await doc(`emergency_recordings/${recId}`)).toBeDefined();
    const r = await purgeDeletedRecordings(Date.now() + 24 * 60 * 60 * 1000 + 60_000);
    expect(r).toEqual({ purged: 1, failed: 0 });
    expect(await doc(`emergency_recordings/${recId}`)).toBeUndefined();
    expect((await db.collection(`emergency_recordings/${recId}/audio_chunks`).get()).size).toBe(0);
    expect((await db.collection(`emergency_recordings/${recId}/access_log`).get()).size).toBe(0);
    const [files] = await bucket().getFiles({ prefix: `recordings/${P.uid}/${recId}/` });
    expect(files).toHaveLength(0);
    // Run again: nothing left to do
    expect((await purgeDeletedRecordings(Date.now() + 25 * 60 * 60 * 1000)).purged).toBe(0);
  });

  it("R9 video: segment parts upload with kind/segment/parts, mismatches are refused, playback joins parts", async () => {
    expect((await as(P).post("/v1/recordings").send({
      recordingId: videoId, key: videoKey.toString("base64"), startedAt: new Date().toISOString(), trigger: "lockScreen", kind: "video",
    })).status).toBe(201);
    const half = Math.floor(segment0.length / 2);
    const parts = [
      { seq: 0, segment: 0, parts: 2, plain: segment0.subarray(0, half) },
      { seq: 1, segment: 0, parts: 2, plain: segment0.subarray(half) },
      { seq: 64, segment: 1, parts: 1, plain: segment1 },
    ];
    for (const p of parts) {
      const data = seal(videoKey, videoId, p.seq, p.plain);
      const r = await as(P).post(`/v1/recordings/${videoId}/chunks`).send({
        seq: p.seq, segment: p.segment, parts: p.parts, kind: "video", durationMs: 5_000, data: data.toString("base64"), sha256: sha256(data),
      });
      expect(r.status).toBe(201);
    }
    const junk = seal(videoKey, videoId, 2, Buffer.from("junk"));
    // wrong segment for the seq; "audio" part on a video recording; parts on an audio recording
    expect((await as(P).post(`/v1/recordings/${videoId}/chunks`).send({ seq: 2, segment: 1, kind: "video", data: junk.toString("base64") })).status).toBe(400);
    expect((await as(P).post(`/v1/recordings/${videoId}/chunks`).send({ seq: 2, kind: "audio", data: junk.toString("base64") })).status).toBe(400);
    const audioId = crypto.randomUUID();
    expect((await as(P).post("/v1/recordings").send({ recordingId: audioId, key: videoKey.toString("base64") })).status).toBe(201);
    expect((await as(P).post(`/v1/recordings/${audioId}/chunks`).send({ seq: 0, parts: 1, data: junk.toString("base64") })).status).toBe(400);
    expect((await as(P).post(`/v1/recordings/${audioId}/chunks`).send({ seq: 0, kind: "video", data: junk.toString("base64") })).status).toBe(400);
    expect((await as(P).post(`/v1/recordings/${videoId}/finish`).send({})).status).toBe(200);
    expect(await doc(`emergency_recordings/${videoId}`)).toMatchObject({ kind: "video", chunkCount: 3, status: "finished" });

    const play = await as(G1).get(`/v1/recordings/${videoId}/playback`);
    expect(play.status).toBe(200);
    expect(play.body.kind).toBe("video");
    expect(play.body.chunks.map((c: any) => [c.seq, c.segment, c.parts])).toEqual([[0, 0, 2], [1, 0, 2], [64, 1, 1]]);
    const bySegment = new Map<number, Buffer[]>();
    for (const c of play.body.chunks) {
      const bytes = Buffer.from(await (await realFetch(c.url)).arrayBuffer());
      const open = unseal(videoKey, videoId, c.seq, bytes);
      bySegment.set(c.segment, [...(bySegment.get(c.segment) ?? []), open]);
    }
    expect(Buffer.concat(bySegment.get(0)!).equals(segment0)).toBe(true);
    expect(Buffer.concat(bySegment.get(1)!).equals(segment1)).toBe(true);
    keptRecordingId = videoId;
  });

  it("R10 chunk rate limit: a caller hammering the chunk route gets 429 (120/min audio bucket)", async () => {
    // The stranger's requests are refused anyway (400 / 403); the limiter runs first
    const statuses: number[] = [];
    for (let i = 0; i < 125 && !statuses.includes(429); i++) {
      statuses.push((await as(S).post(`/v1/recordings/${videoId}/chunks`).send({ seq: -1, data: "x" })).status);
    }
    expect(statuses).toContain(429);
    expect(statuses.indexOf(429)).toBeGreaterThanOrEqual(115);
    expect(statuses.slice(0, statuses.indexOf(429)).every((s) => s === 400)).toBe(true);
    // Per caller: P's uploads still go through
    const data = seal(videoKey, videoId, 128, Buffer.from("more"));
    expect((await as(P).post(`/v1/recordings/${videoId}/chunks`).send({ seq: 128, kind: "video", data: data.toString("base64") })).status).toBe(201);
  });

  it("R11 P turns G1's emergency audio off: G1 can no longer list or play", async () => {
    expect((await as(P).put(`/v1/protected/guardians/${G1.uid}/permissions`).send({ canHearEmergencyAudio: false })).status).toBe(200);
    expect((await as(G1).get(`/v1/recordings?personId=${P.uid}`)).status).toBe(403);
    expect((await as(G1).get(`/v1/recordings/${videoId}/playback`)).status).toBe(403);
    expect((await as(P).get(`/v1/recordings/${videoId}/playback`)).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
describe("E: ending an SOS", () => {
  let first = "";
  let duress = "";

  it("E1 biometric end resolves it and tells both guardians she's safe", async () => {
    first = await triggerSOS(P);
    const r = await as(P).post("/v1/sos/resolve").send({ sosEventId: first, resolution: "protectedCancelled", endedVia: "biometric" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ success: true, sosEventId: first });
    expect(await doc(`sos_events/${first}`)).toMatchObject({ escalationState: "resolved", resolvedBy: P.uid, endedVia: "biometric", resolution: "protectedCancelled" });
    for (const g of [G1, G2]) expect(pushesTo(g, (p) => p.action === "sos_resolved_by_person" && p.sos_id === first)).toHaveLength(1);
  });

  it("E2 duress end: looks the same to the phone, but stays open, escalation untouched, both guardians alerted", async () => {
    duress = await triggerSOS(P);
    expect(duress).not.toBe(first);
    const before = (await doc(`sos_events/${duress}`))!;
    const r = await as(P).post("/v1/sos/resolve").send({ sosEventId: duress, resolution: "protectedCancelled", endedVia: "duress" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ success: true, sosEventId: duress }); // same shape as E1
    const after = (await doc(`sos_events/${duress}`))!;
    expect(after.resolvedAt ?? null).toBeNull();
    expect(after).toMatchObject({ duressCancelled: true, endedVia: "duress" });
    expect(after.escalationState).not.toBe("resolved");
    for (const f of ["escalationState", "escalationNextStep", "escalationNextAt", "escalationSent"]) {
      expect(JSON.stringify(after[f] ?? null)).toBe(JSON.stringify(before[f] ?? null));
    }
    for (const g of [G1, G2]) expect(pushesTo(g, (p) => p.kind === "sos_coercion" && p.sos_id === duress)).toHaveLength(1);
    expect(pushesTo(P, (p) => p.sos_id === duress)).toHaveLength(0);
  });

  it("E3 a replayed duress end is a no-op (no second alert)", async () => {
    const r = await as(P).post("/v1/sos/resolve").send({ sosEventId: duress, resolution: "protectedCancelled", endedVia: "duress" });
    expect(r.status).toBe(200);
    for (const g of [G1, G2]) expect(pushesTo(g, (p) => p.kind === "sos_coercion" && p.sos_id === duress)).toHaveLength(1);
  });

  it("E3b the escalation keeps running after a duress end (and stops after a real end)", async () => {
    // onSOSCreated's work, run here (this suite's project has no triggers): the first step is due now
    const ran = await advanceEscalation(duress, new Date());
    expect(ran.ran).not.toBeNull();
    const alerts = [G1, G2].flatMap((g) => pushesTo(g, (p) => p.action === "sos_alert" && p.sos_id === duress && p.kind !== "sos_coercion"));
    expect(alerts.length).toBeGreaterThan(0);
    expect(Object.keys((await doc(`sos_events/${duress}`))!.escalationSent ?? {}).length).toBeGreaterThan(0);
    expect((await advanceEscalation(first, new Date(Date.now() + 3_600_000))).ran).toBeNull();
  });

  it("E4 a guardian can't send endedVia (400); a stranger can't resolve (403); the guardian still sees it open", async () => {
    expect((await as(G1).post("/v1/sos/resolve").send({ sosEventId: duress, resolution: "guardianConfirmedSafe", endedVia: "biometric" })).status).toBe(400);
    expect((await as(S).post("/v1/sos/resolve").send({ sosEventId: duress, resolution: "guardianConfirmedSafe" })).status).toBe(403);
    const active = await as(G1).get(`/v1/guardian/sos/active?personId=${P.uid}`);
    expect(active.status).toBe(200);
    expect(active.body.active).toBe(true);
    expect((await doc(`sos_events/${duress}`))?.resolvedAt ?? null).toBeNull();
  });

  it("E5 failed attempts to end it: the guardians are alerted once, at the 5th", async () => {
    const report = (attempts: number) => as(P).post("/v1/sos/end-failed").send({ sosEventId: duress, attempts });
    expect((await report(2)).body.guardiansAlerted).toBe(false);
    expect((await report(5)).body.guardiansAlerted).toBe(true);
    expect((await report(5)).body.guardiansAlerted).toBe(false);
    expect((await report(6)).body.guardiansAlerted).toBe(false);
    expect((await as(G1).post("/v1/sos/end-failed").send({ sosEventId: duress, attempts: 9 })).status).toBe(403);
    expect(await doc(`sos_events/${duress}`)).toMatchObject({ endFailedAttempts: 6 });
    for (const g of [G1, G2]) expect(pushesTo(g, (p) => p.kind === "sos_end_failed" && p.sos_id === duress)).toHaveLength(1);
  });

  it("E6 P can't delete the account (409 SOS_ACTIVE) or a recording (409 sos_active) after a duress end", async () => {
    const rec = await as(P).delete(`/v1/recordings/${keptRecordingId}`);
    expect(rec.status).toBe(409);
    expect(rec.body.code).toBe("sos_active");
    expect((await doc(`emergency_recordings/${keptRecordingId}`))?.deletedAt).toBeUndefined();
    const r = await as(P).post("/v1/user/delete").send({});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("SOS_ACTIVE");
    expect(await doc(`users/${P.uid}`)).toBeDefined();
  });

  it("E7 G1 closes it; P's own timeline leaves out the guardian-only entry, G1's view has it", async () => {
    expect((await as(G1).post("/v1/sos/resolve").send({ sosEventId: duress, resolution: "guardianConfirmedSafe" })).status).toBe(200);
    expect(ms((await doc(`sos_events/${duress}`))?.resolvedAt)).not.toBeNull();
    const guardianOnly = await db.collection("timeline_entries").where("userId", "==", P.uid).where("audience", "==", "guardians").get();
    expect(guardianOnly.size).toBe(1);
    const own = await as(P).get("/v1/timeline?limit=200");
    const seen = await as(G1).get(`/v1/timeline?personId=${P.uid}&limit=200`);
    expect(own.status).toBe(200);
    expect(seen.status).toBe(200);
    const ids = (r: request.Response) => r.body.entries.map((e: any) => e.id);
    expect(ids(own)).not.toContain(guardianOnly.docs[0].id);
    expect(ids(seen)).toContain(guardianOnly.docs[0].id);
    const resolved = (r: request.Response) => r.body.entries.filter((e: any) => e.type === "sosResolved").length;
    expect(resolved(seen)).toBe(resolved(own) + 1);
  });

  it("E8 P's data export shows the duress end as a normal end (no duress, no failed attempts)", async () => {
    const r = await as(P).post("/v1/user/export").send({});
    expect(r.status).toBe(200);
    const mine = r.body.sosEvents.find((s: any) => s.id === duress);
    expect(mine).toBeDefined();
    expect(mine.duressCancelled).toBeUndefined();
    expect(mine.duressCancelledAt).toBeUndefined();
    expect(mine.endFailedAttempts).toBeUndefined();
    expect(mine).toMatchObject({ endedVia: "safeCode", resolution: "protectedCancelled", escalationState: "resolved", resolvedBy: P.uid });
    expect(JSON.stringify(r.body)).not.toContain("duress");
    // The escalation step that ran after the "end" (E3b) is not in her copy either
    const truth = (await doc(`sos_events/${duress}`))!;
    expect(Object.keys(truth.escalationSent).length).toBeGreaterThan(0);
    expect(mine.escalationSent).toEqual({});
    expect(mine.escalationLog).toEqual([]);
    // The guardians' truth is untouched
    expect(truth).toMatchObject({ duressCancelled: true, endFailedAttempts: 6 });
  });
});

// ---------------------------------------------------------------------------
describe("C: safety check (确认平安)", () => {
  const ids: Record<string, string> = {};
  const create = (g: Bot, windowMinutes = 5) => as(g).post("/v1/safety-check").send({ personId: P.uid, windowMinutes });
  const latest = async (g: Bot) => (await as(g).get(`/v1/safety-check/latest?personId=${P.uid}`)).body;
  const statusesTo = (g: Bot, id: string) => pushesTo(g, (p) => p.action === "safety_check_result" && p.check_id === id).map((p) => p.payload.status);
  /** Move a guardian's checks back so the hourly limit no longer counts them (daily still does) */
  async function ageChecks(g: Bot, hours: number) {
    const snap = await db.collection("safety_checks").where("guardianId", "==", g.uid).get();
    await Promise.all(snap.docs.map((d) => d.ref.update({
      createdAt: admin.firestore.Timestamp.fromMillis(ms(d.data().createdAt)! - hours * 3_600_000),
    })));
  }
  async function makeOverdue(id: string) {
    await db.doc(`safety_checks/${id}`).update({ dueAt: admin.firestore.Timestamp.fromMillis(Date.now() - 60_000) });
  }

  it("C1 G1 asks; P is pushed and sees it pending; codeword → G1 sees confirmed", async () => {
    const r = await create(G1);
    expect(r.status).toBe(201);
    ids.c1 = r.body.check.id;
    expect(pushesTo(P, (p) => p.action === "safety_check_request" && p.check_id === ids.c1)).toHaveLength(1);
    const pending = await as(P).get("/v1/safety-check/pending");
    expect(pending.body.checks.map((c: any) => c.id)).toContain(ids.c1);
    expect(pending.body.checks.find((c: any) => c.id === ids.c1)).toMatchObject({ state: "open", triesLeft: 3 });
    // Asking again while it is open returns the same check
    const again = await create(G1);
    expect(again.status).toBe(200);
    expect(again.body.check.id).toBe(ids.c1);

    const answer = await as(P).post(`/v1/safety-check/${ids.c1}/respond`).send({ outcome: "codeword" });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ received: true });
    expect((await latest(G1)).check).toMatchObject({ id: ids.c1, status: "confirmed", requestedByMe: true });
    expect(statusesTo(G1, ids.c1)).toEqual(["confirmed"]);
    expect(statusesTo(G2, ids.c1)).toEqual([]);
    expect(await doc(`safety_checks/${ids.c1}`)).toMatchObject({ status: "confirmed", notify: null, notifyUntil: null });
  });

  it("C2 duress answer: same reply to the phone, server raises the SOS, guardians never see 'confirmed'", async () => {
    const r = await create(G1);
    expect(r.status).toBe(201);
    ids.c2 = r.body.check.id;
    const answer = await as(P).post(`/v1/safety-check/${ids.c2}/respond`).send({ outcome: "duress", latitude: 31.2, longitude: 121.5 });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ received: true });
    const check = (await doc(`safety_checks/${ids.c2}`))!;
    expect(check.status).toBe("duress");
    expect(typeof check.sosEventId).toBe("string");
    const sos = (await doc(`sos_events/${check.sosEventId}`))!;
    expect(sos).toMatchObject({ protectedPersonId: P.uid, triggerMethod: "duressPassword" });
    expect(sos.resolvedAt ?? null).toBeNull();
    expect((await latest(G1)).check).toMatchObject({ id: ids.c2, status: "duress", sosEventId: check.sosEventId });
    expect(statusesTo(G1, ids.c2)).toEqual(["duress"]);
    expect(statusesTo(G2, ids.c2)).toEqual(["duress"]); // everyone, for duress
    // The person's own view of it: "answered", like C1
    const mine = await as(P).get(`/v1/safety-check/${ids.c2}`);
    expect(mine.body).toEqual({ role: "person", check: expect.objectContaining({ state: "answered" }) });
    expect(JSON.stringify(mine.body)).not.toContain("duress");
    // The answer again: still the same reply, nothing new
    expect((await as(P).post(`/v1/safety-check/${ids.c2}/respond`).send({ outcome: "duress" })).body).toEqual({ received: true });
    expect(statusesTo(G1, ids.c2)).toEqual(["duress"]);
    // Clean up: a guardian closes that SOS
    expect((await as(G1).post("/v1/sos/resolve").send({ sosEventId: check.sosEventId, resolution: "guardianConfirmedSafe" })).status).toBe(200);
  });

  it("C3 wrong codeword ×3 → failed (locked), G1 told once", async () => {
    const r = await create(G1);
    ids.c3 = r.body.check.id;
    const wrong = () => as(P).post(`/v1/safety-check/${ids.c3}/respond`).send({ outcome: "wrong" });
    expect((await wrong()).body).toEqual({ received: false, triesLeft: 2, locked: false });
    expect((await wrong()).body).toEqual({ received: false, triesLeft: 1, locked: false });
    expect((await wrong()).body).toEqual({ received: false, triesLeft: 0, locked: true });
    expect((await wrong()).body).toEqual({ received: false, triesLeft: 0, locked: true });
    expect(await doc(`safety_checks/${ids.c3}`)).toMatchObject({ status: "failed", wrongAttempts: 3 });
    expect(statusesTo(G1, ids.c3)).toEqual(["failed"]);
  });

  it("C4 hourly limit: G1's 4th check in an hour is 429 RATE_LIMITED", async () => {
    const r = await create(G1);
    expect(r.status).toBe(429);
    expect(r.body.code).toBe("RATE_LIMITED");
    expect(r.body.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("C5 no answer: the deadline job (run twice at once, then again) marks no_response and tells G2 once", async () => {
    const r = await create(G2);
    expect(r.status).toBe(201);
    ids.c5 = r.body.check.id;
    await makeOverdue(ids.c5);
    const now = Date.now();
    const runs = await Promise.all([runSafetyDeadlineChecks(now), runSafetyDeadlineChecks(now)]);
    expect(runs.map((x: any) => x.checks).sort()).toEqual([0, 1]);
    await runSafetyDeadlineChecks(Date.now());
    const check = (await doc(`safety_checks/${ids.c5}`))!;
    expect(check).toMatchObject({ status: "no_response", notify: null, notifyUntil: null });
    expect(ms(check.timedOutAt)).toBe(now);
    expect(statusesTo(G2, ids.c5)).toEqual(["no_response"]);
    expect(statusesTo(G1, ids.c5)).toEqual([]);
  });

  it("C6 an answer without passcode or codeword is stored as confirmed_unverified", async () => {
    const r = await create(G2);
    ids.c6 = r.body.check.id;
    expect((await as(P).post(`/v1/safety-check/${ids.c6}/respond`).send({ outcome: "unverified" })).body).toEqual({ received: true });
    expect((await doc(`safety_checks/${ids.c6}`))?.status).toBe("confirmed_unverified");
    expect((await latest(G2)).check).toMatchObject({ id: ids.c6, status: "confirmed_unverified" });
    expect(statusesTo(G2, ids.c6)).toEqual(["confirmed_unverified"]);
  });

  it("C7 escalate: G2 tells the other guardians once; an answered check can't be escalated; 2 a day", async () => {
    const e = await as(G2).post(`/v1/safety-check/${ids.c5}/escalate`).send({});
    expect(e.status).toBe(200);
    expect(e.body).toEqual({ escalated: true, alreadyEscalated: false, otherGuardians: 1 });
    const again = await as(G2).post(`/v1/safety-check/${ids.c5}/escalate`).send({});
    expect(again.body.alreadyEscalated).toBe(true);
    expect(pushesTo(G1, (p) => p.action === "safety_check_escalated" && p.check_id === ids.c5)).toHaveLength(1);
    expect(pushesTo(G2, (p) => p.action === "safety_check_escalated")).toHaveLength(0);
    expect((await as(G2).post(`/v1/safety-check/${ids.c6}/escalate`).send({})).body.code).toBe("NOT_OVERDUE");
    // G1 can't escalate G2's check (not in its audience)
    expect((await as(G1).post(`/v1/safety-check/${ids.c5}/escalate`).send({})).status).toBe(404);

    const c7 = await create(G2);
    ids.c7 = c7.body.check.id;
    await makeOverdue(ids.c7);
    expect((await as(G2).post(`/v1/safety-check/${ids.c7}/escalate`).send({})).status).toBe(200);
    await ageChecks(G2, 2); // out of the hourly window, still today
    const c8 = await create(G2);
    expect(c8.status).toBe(201);
    ids.c8 = c8.body.check.id;
    await makeOverdue(ids.c8);
    const third = await as(G2).post(`/v1/safety-check/${ids.c8}/escalate`).send({});
    expect(third.status).toBe(429);
    expect(third.body.code).toBe("ESCALATION_LIMIT");
    expect((await doc(`safety_checks/${ids.c8}`))?.escalatedAt).toBeNull();
  });

  it("C8 daily cap: a guardian's 7th check in 24 h is 429 DAILY_LIMIT", async () => {
    await ageChecks(G2, 2);
    // G2 has 4 checks today (c5–c8); two more from earlier today make 6
    for (let i = 0; i < 2; i++) {
      await db.collection("safety_checks").add({
        personId: P.uid, guardianId: G2.uid, guardianName: G2.name, audience: [G2.uid], proactive: false, status: "confirmed",
        windowMinutes: 5, createdAt: admin.firestore.Timestamp.fromMillis(Date.now() - 5 * 3_600_000), dueAt: null,
        respondedAt: null, wrongAttempts: 0, sosEventId: null, escalatedAt: null, escalatedBy: null,
        notify: null, notifyUntil: null, escalation: null, escalationUntil: null,
      });
    }
    const r = await create(G2);
    expect(r.status).toBe(429);
    expect(r.body.code).toBe("DAILY_LIMIT");
  });

  it("C9 P turns G1's checks off → 403 TURNED_OFF (before any rate limit); back on", async () => {
    expect((await as(P).put("/v1/safety-check/requests").send({ guardianId: G1.uid, allowed: false })).status).toBe(200);
    expect((await doc(`guardian_links/${G1.uid}_${P.uid}`))?.safetyChecksOff).toBe(true);
    expect((await as(P).get("/v1/safety-check/requests")).body.off).toEqual([G1.uid]);
    const r = await create(G1);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("TURNED_OFF");
    expect((await latest(G1)).requestsOff).toBe(true);
    expect((await as(P).put("/v1/safety-check/requests").send({ guardianId: G1.uid, allowed: true })).status).toBe(200);
    expect((await latest(G1)).requestsOff).toBe(false);
    // P can't change a link that isn't theirs
    expect((await as(S).put("/v1/safety-check/requests").send({ guardianId: G1.uid, allowed: false })).status).toBe(404);
  });

  it("C10 the stranger can't ask, read, answer or escalate", async () => {
    const r = await as(S).post("/v1/safety-check").send({ personId: P.uid });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("NOT_LINKED");
    expect((await as(S).get(`/v1/safety-check/${ids.c1}`)).status).toBe(404);
    expect((await as(S).get(`/v1/safety-check/latest?personId=${P.uid}`)).status).toBe(403);
    expect((await as(S).post(`/v1/safety-check/${ids.c8}/respond`).send({ outcome: "codeword" })).status).toBe(404);
    expect((await as(S).post(`/v1/safety-check/${ids.c8}/escalate`).send({})).status).toBe(404);
    expect((await doc(`safety_checks/${ids.c8}`))?.status).toBe("pending");
  });

  it("C11 safe word changed → guardians told, safeWordChangedAt set; a codeword answer is then confirmed_recent_word", async () => {
    expect((await as(P).post("/v1/safety-check/safe-word").send({ change: "bogus" })).status).toBe(400);
    const t0 = Date.now();
    const r = await as(P).post("/v1/safety-check/safe-word").send({ change: "changed" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ received: true, guardiansTold: 2 });
    const user = (await doc(`users/${P.uid}`))!;
    expect(ms(user.safeWordChangedAt)).toBeGreaterThanOrEqual(t0 - 5_000);
    expect(user.safeWordChange).toBe("changed");
    for (const g of [G1, G2]) expect(pushesTo(g, (p) => p.action === "safe_word_changed")).toHaveLength(1);

    await ageChecks(G1, 2);
    const c = await create(G1);
    expect(c.status).toBe(201);
    ids.c11 = c.body.check.id;
    expect((await as(P).post(`/v1/safety-check/${ids.c11}/respond`).send({ outcome: "codeword" })).body).toEqual({ received: true });
    expect((await latest(G1)).check).toMatchObject({ id: ids.c11, status: "confirmed_recent_word" });
    expect(statusesTo(G1, ids.c11)).toEqual(["confirmed_recent_word"]);
  });
});

// ---------------------------------------------------------------------------
describe("V: travel advisories", () => {
  const BANGKOK = { latitude: 13.7563, longitude: 100.5018 };
  const BANGKOK_2 = { latitude: 13.7367, longitude: 100.5232 };
  const CHIANG_MAI = { latitude: 18.7883, longitude: 98.9853 };
  const TOKYO = { latitude: 35.6762, longitude: 139.6503 };
  const OSAKA = { latitude: 34.6937, longitude: 135.5023 };
  const run = Date.now().toString(36);
  let adv1 = "";
  let adv2 = "";
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sec-e2e-advisory-"));

  function advisoryFile(name: string, sourceRef: string): string {
    const file = path.join(tmp, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify({
      countries: ["TH"],
      severity: "warning",
      title: { "zh-Hans": `测试提醒 ${name}`, en: `Test advisory ${name}` },
      body: { "zh-Hans": "端到端测试，不是真的提醒。", en: "End-to-end test, not a real advisory." },
      sourceUrl: "https://example.org/e2e-advisory",
      sourceName: "e2e",
      sourceRef,
      issuedAt: new Date(Date.now() - 3_600_000).toISOString(),
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    }));
    return file;
  }
  const ingest = (file: string) => ingestAdvisories(new ManualFileSource(file), db, {
    apply: true, createdBy: "e2e-bots-security", toTimestamp: (d: Date) => admin.firestore.Timestamp.fromDate(d),
  });

  async function report(b: Bot, at: { latitude: number; longitude: number }) {
    const r = await as(b).post("/v1/location/report").send({ userId: b.uid, ...at, accuracy: 10, speed: 0, timestamp: new Date().toISOString() });
    expect(r.status).toBe(200);
  }
  const countryOf = (b: Bot) => waitFor(async () => (await doc(`user_telemetry/${b.uid}`))?.currentCountry ?? null, (c) => c !== null);
  const advisoryPushes = (b: Bot, id: string) => pushesTo(b, (p) => p.action === "travel_advisory" && p.advisoryId === id);
  const deliveries = async (id: string) => (await db.collection("advisory_deliveries").where("advisoryId", "==", id).get())
    .docs.map((d) => ({ userId: d.data().userId, status: d.data().status }));

  beforeAll(async () => {
    // Reverse geocoding answered from the cache (with the country): never Google
    const cells: [typeof BANGKOK, string, string][] = [
      [BANGKOK, "Bangkok", "TH"], [BANGKOK_2, "Bangkok (Silom)", "TH"], [CHIANG_MAI, "Chiang Mai", "TH"], [TOKYO, "Tokyo", "JP"], [OSAKA, "Osaka", "JP"],
    ];
    for (const [c, address, countryCode] of cells) {
      await db.collection("geocoding_cache").doc(geocodeCellKey(c.latitude, c.longitude))
        .set({ address, countryCode, cachedAt: admin.firestore.Timestamp.now() });
    }
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("V1 location reports set currentCountry from the cached geocode: P and O in TH, J and A in JP", async () => {
    expect((await as(O).put("/v1/user/notification-preferences").send({ advisoryAlerts: false })).status).toBe(200);
    await report(P, BANGKOK);
    await report(O, CHIANG_MAI);
    await report(J, TOKYO);
    await report(A, OSAKA);
    expect(await countryOf(P)).toBe("TH");
    expect(await countryOf(O)).toBe("TH");
    expect(await countryOf(J)).toBe("JP");
    expect(await countryOf(A)).toBe("JP");
  });

  it("V2 operator ingestion (add-advisory.js path) creates it once; the fan-out (trigger + a duplicate page at once) pushes P once", async () => {
    // Warm this instance's per-country cache the way the home screen does (TH: none yet)
    advisories.__clearAdvisoryCache();
    expect((await as(J).get("/v1/advisories?country=TH")).body.advisories).toEqual([]);

    const file = advisoryFile("one", `e2e-${run}-1`);
    const items = await ingest(file);
    expect(items.map((i: any) => i.outcome)).toEqual(["created"]);
    adv1 = items[0].id;
    expect((await ingest(file)).map((i: any) => i.outcome)).toEqual(["exists"]);
    expect(await doc(`travel_advisories/${adv1}`)).toMatchObject({ countries: ["TH"], status: "active", fanout: { status: "pending" } });

    await Promise.all([
      advisories.startAdvisoryFanout(adv1),
      advisories.runAdvisoryPage({ advisoryId: adv1, country: "TH", after: null, page: 0 }),
    ]);
    expect(await deliveries(adv1)).toEqual([{ userId: P.uid, status: "sent" }]);
    expect(advisoryPushes(P, adv1)).toHaveLength(1);
    for (const b of [O, J, A]) expect(advisoryPushes(b, adv1)).toHaveLength(0);
    const fanout = (await doc(`travel_advisories/${adv1}`))!.fanout;
    expect(fanout).toMatchObject({ status: "done", countriesDone: ["TH"] });
  });

  it("V3 running the fan-out again pushes nobody twice", async () => {
    await advisories.startAdvisoryFanout(adv1);
    await advisories.runAdvisoryPage({ advisoryId: adv1, country: "TH", after: null, page: 0 });
    expect(await deliveries(adv1)).toEqual([{ userId: P.uid, status: "sent" }]);
    expect(advisoryPushes(P, adv1)).toHaveLength(1);
  });

  it("V4 arrival: A's report moves her to TH shortly after the fan-out → pushed once, also when reported/queued again", async () => {
    // No cache clearing here: this instance listed TH as "no advisories" (V2) moments
    // a minute ago, as a production instance serving home screens would have
    await report(A, BANGKOK_2);
    expect(await countryOf(A)).toBe("TH");
    const sent = await waitFor(async () => (await doc(`advisory_deliveries/${adv1}_${A.uid}`))?.status, (s) => s === "sent", 5_000);
    expect(sent).toBe("sent");
    expect(advisoryPushes(A, adv1)).toHaveLength(1);
    await report(A, BANGKOK);
    await advisories.queueArrivalDelivery(A.uid, "TH");
    await advisories.queueArrivalDelivery(A.uid, "TH");
    expect(advisoryPushes(A, adv1)).toHaveLength(1);
    expect((await deliveries(adv1)).sort((x, y) => x.userId.localeCompare(y.userId))).toEqual([
      { userId: A.uid, status: "sent" }, { userId: P.uid, status: "sent" },
    ]);
  });

  it("V5 GET /v1/advisories/current: P (TH) gets it, J (JP) doesn't; an expired advisory is never listed", async () => {
    const expiredId = `e2e-expired-${run}`;
    await db.collection("travel_advisories").doc(expiredId).set({
      countries: ["TH"], severity: "critical", title: { "zh-Hans": "过期", en: "Expired" }, body: { "zh-Hans": "过期", en: "Expired" },
      sourceUrl: "https://example.org/expired", sourceName: "e2e", sourceRef: expiredId, notify: true, status: "active", source: "manual",
      issuedAt: admin.firestore.Timestamp.fromMillis(Date.now() - 10 * 86_400_000),
      expiresAt: admin.firestore.Timestamp.fromMillis(Date.now() - 3_600_000),
      fanout: { status: "done" },
    });
    advisories.__clearAdvisoryCache(); // the list is cached per instance for a minute by design
    const p = await as(P).get("/v1/advisories/current?lang=en");
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ country: "TH", countrySource: "location" });
    expect(p.body.advisories.map((a: any) => a.id)).toEqual([adv1]);
    const j = await as(J).get("/v1/advisories/current");
    expect(j.body.country).toBe("JP");
    expect(j.body.advisories).toEqual([]);
    const one = await as(P).get(`/v1/advisories/${expiredId}`);
    expect(one.status).toBe(200);
    expect(one.body.advisory).toMatchObject({ id: expiredId, active: false });
  });

  it("V6 backstop: a stalled 'running' fan-out (and a stale pending claim) is completed, once", async () => {
    const items = await ingest(advisoryFile("two", `e2e-${run}-2`));
    adv2 = items[0].id;
    const stalled = admin.firestore.Timestamp.fromMillis(Date.now() - 20 * 60_000);
    await db.doc(`travel_advisories/${adv2}`).update({
      fanout: { status: "running", startedAt: stalled, progressAt: stalled, countriesDone: [], sentCount: 0 },
    });
    // P's push crashed after its claim 11 minutes ago
    await db.doc(`advisory_deliveries/${adv2}_${P.uid}`).set({
      advisoryId: adv2, userId: P.uid, country: "TH", status: "pending", attempts: 1,
      claimedAt: admin.firestore.Timestamp.fromMillis(Date.now() - 11 * 60_000),
      expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + 60 * 86_400_000),
    });

    const stats = await advisories.runAdvisoryBackstop({ nowMs: Date.now() });
    expect(stats).toMatchObject({ resumed: 1, failed: 0 });
    const advisory = (await doc(`travel_advisories/${adv2}`))!;
    expect(advisory.fanout).toMatchObject({ status: "done", recoveries: 1, countriesDone: ["TH"] });
    expect((await deliveries(adv2)).sort((x, y) => x.userId.localeCompare(y.userId))).toEqual([
      { userId: A.uid, status: "sent" }, { userId: P.uid, status: "sent" },
    ]);
    expect((await doc(`advisory_deliveries/${adv2}_${P.uid}`))?.attempts).toBe(2);
    expect(advisoryPushes(P, adv2)).toHaveLength(1);
    expect(advisoryPushes(A, adv2)).toHaveLength(1);
    for (const b of [O, J]) expect(advisoryPushes(b, adv2)).toHaveLength(0);

    const again = await advisories.runAdvisoryBackstop({ nowMs: Date.now() });
    expect(again).toMatchObject({ resumed: 0, claimsRetried: 0 });
    expect(advisoryPushes(P, adv2)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe("K: consulate directory", () => {
  // GET /v1/consulate as it was before the directory rewrite (captured from c750daf)
  const old = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "consulate-c750daf.json"), "utf8")).countries as any[];

  it("K1 the list keeps every old country and every old field (same types)", async () => {
    const r = await as(S).get("/v1/consulate");
    expect(r.status).toBe(200);
    const now = new Map((r.body as any[]).map((c) => [c.countryCode, c]));
    for (const o of old) {
      const c = now.get(o.countryCode);
      expect(c).toBeDefined();
      for (const field of ["countryCode", "name", "flag", "emergency", "police", "ambulance", "embassy"]) {
        expect(typeof c[field]).toBe("string");
        expect(c[field].length).toBeGreaterThan(0);
      }
      expect(c.name).toBe(o.name);
      expect(c.flag).toBe(o.flag);
      expect(Array.isArray(c.consulates)).toBe(true);
      for (const k of c.consulates) {
        expect(typeof k.city).toBe("string");
        expect(typeof k.phone).toBe("string");
      }
      // Every city the old list had is still there (numbers may have been corrected)
      const cities = new Set(c.consulates.map((k: any) => k.city));
      for (const k of o.consulates) expect(cities.has(k.city)).toBe(true);
    }
    expect(now.size).toBeGreaterThan(old.length);
  });

  it("K2 one country keeps the old fields too; new countries SA, AE, ZW, NG are there (NG police 112)", async () => {
    const th = await as(S).get("/v1/consulate/th");
    expect(th.status).toBe(200);
    const oldTh = old.find((o) => o.countryCode === "TH");
    for (const field of Object.keys(oldTh)) expect(th.body[field]).toBeDefined();
    for (const code of ["SA", "AE", "ZW", "NG"]) {
      expect(old.some((o) => o.countryCode === code)).toBe(false);
      const r = await as(S).get(`/v1/consulate/${code}`);
      expect(r.status).toBe(200);
      expect(r.body.countryCode).toBe(code);
      expect(r.body.embassy).toMatch(/^\+\d/);
    }
    const ng = await as(S).get("/v1/consulate/NG");
    expect(ng.body.police).toBe("112");
    // SA lists its unified 911 first (the SOS number); the dedicated police line is still there
    const sa = (await as(S).get("/v1/consulate/SA")).body;
    expect(sa.emergency).toBe("911");
    expect(sa.emergencyNumbers).toEqual(expect.arrayContaining([{ key: "police", number: "999" }]));
    expect((await as(S).get("/v1/consulate/AE")).body).toMatchObject({ emergency: "998", police: "999" });
    expect((await as(S).get("/v1/consulate/ZZ")).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
describe("X: account erasure, once every SOS is over", () => {
  it("X1 P deletes the account: recordings (documents, keys, Storage), SOS and safety checks are gone", async () => {
    const [before] = await bucket().getFiles({ prefix: `recordings/${P.uid}/` });
    expect(before.length).toBeGreaterThan(0);
    const r = await as(P).post("/v1/user/delete").send({});
    expect(r.status).toBe(200);
    expect(await doc(`users/${P.uid}`)).toBeUndefined();
    for (const [col, field] of [["emergency_recordings", "ownerId"], ["sos_events", "protectedPersonId"], ["safety_checks", "personId"]]) {
      expect((await db.collection(col).where(field, "==", P.uid).get()).size).toBe(0);
    }
    expect(await doc(`emergency_recordings/${keptRecordingId}`)).toBeUndefined();
    expect((await db.collection(`emergency_recordings/${keptRecordingId}/audio_chunks`).get()).size).toBe(0);
    const [after] = await bucket().getFiles({ prefix: `recordings/${P.uid}/` });
    expect(after).toHaveLength(0);
    // The guardians lose the link
    expect((await as(G1).get(`/v1/recordings?personId=${P.uid}`)).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
describe("Z: nothing left the machine", () => {
  it("Z1 no Twilio call, no outbound request (geocoding, BigQuery, …), every push was captured", () => {
    expect(twilioCalls).toEqual([]);
    expect(blockedHosts).toEqual([]);
    expect(pushes.filter((p) => p.uid.startsWith("unknown:"))).toEqual([]);
  });
});
