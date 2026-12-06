/**
 * Emergency audio recordings (/v1/recordings): encrypted chunks uploaded while the
 * phone records; the owner and guardians with canHearEmergencyAudio list and play
 * them; only the owner deletes.
 *
 * Mom records. Sarah is her guardian with emergency audio on, Lily her guardian with
 * it off, Kai a guardian whose link was revoked, Mallory a stranger.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);

import * as crypto from "crypto";
import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, listDocs, savedFiles, savedMetadata, sentMessages, tokenFor, ts } from "./helpers/fakeAdmin";
import {
  RECORDING_JSON_LIMIT, MAX_CHUNK_BYTES, MAX_CHUNKS, RECORDING_RETENTION_DAYS, recordingChunkPath,
  VIDEO_PARTS_PER_SEGMENT, MAX_VIDEO_SEQ, MAX_VIDEO_CHUNKS, PLAYBACK_LINK_MS, DELETE_GRACE_MS, LATE_UPLOAD_MIN_DAYS,
  ACCESS_LOG, recordingExpiry,
} from "../routes/recordings";
import { purgeDeletedRecordings } from "../scheduled/recordingsPurge";
import { RATE_LIMITS } from "../middleware/rateLimit";

const app = express();
app.use("/v1/recordings", express.json({ limit: RECORDING_JSON_LIMIT }));
app.use("/v1/recordings", require("../routes/recordings").default);

const as = (uid: string) => ({
  get: (p: string) => request(app).get(p).set("Authorization", `Bearer ${tokenFor(uid)}`),
  post: (p: string, body: object = {}) => request(app).post(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
  del: (p: string) => request(app).delete(p).set("Authorization", `Bearer ${tokenFor(uid)}`),
});

const REC = "6F1C2A4B-0D3E-4F5A-9B8C-7D6E5F4A3B2C";
const KEY = crypto.randomBytes(32);
const AUDIO = Buffer.from("not really AAC, but bytes all the same — ten seconds of something");

/** The phone's sealing: AES-256-GCM, nonce ‖ ciphertext ‖ tag, AAD rec:<id>:<seq> */
function seal(plain: Buffer, seq: number, id = REC, key = KEY): Buffer {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, nonce);
  c.setAAD(Buffer.from(`rec:${id}:${seq}`));
  return Buffer.concat([nonce, c.update(plain), c.final(), c.getAuthTag()]);
}
function open(sealed: Buffer, seq: number, key: Buffer, id = REC): Buffer {
  const d = crypto.createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
  d.setAAD(Buffer.from(`rec:${id}:${seq}`));
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([d.update(sealed.subarray(12, sealed.length - 16)), d.final()]);
}

const start = (uid = "mom", body: object = {}) =>
  as(uid).post("/v1/recordings", { recordingId: REC, key: KEY.toString("base64"), startedAt: new Date().toISOString(), trigger: "lockScreen", ...body });
const chunk = (seq: number, uid = "mom", extra: object = {}) => {
  const data = seal(AUDIO, seq);
  return as(uid).post(`/v1/recordings/${REC}/chunks`, {
    seq, durationMs: 10_000, data: data.toString("base64"), sha256: crypto.createHash("sha256").update(data).digest("hex"), ...extra,
  });
};

beforeEach(() => {
  resetFakeAdmin();
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active",
    permissions: { canSeeLocation: true, canSeeBattery: true, canSeeHealth: false, canSeePhoneActivity: false, canHearEmergencyAudio: true } });
  seed("guardian_links/lily_mom", { guardianId: "lily", protectedPersonId: "mom", status: "active",
    permissions: { canSeeLocation: true, canSeeBattery: true, canSeeHealth: true, canSeePhoneActivity: false, canHearEmergencyAudio: false } });
  // An old link with no permission map: audio defaults to off
  seed("guardian_links/owen_mom", { guardianId: "owen", protectedPersonId: "mom", status: "active" });
  seed("guardian_links/kai_mom", { guardianId: "kai", protectedPersonId: "mom", status: "revoked",
    permissions: { canHearEmergencyAudio: true } });
  seed("sos_events/sos1", { protectedPersonId: "mom", status: "active", triggeredAt: ts(Date.now()) });
  seed("sos_events/sosX", { protectedPersonId: "mallory", status: "active", triggeredAt: ts(Date.now()) });
});

describe("start", () => {
  test("needs a signed-in user", async () => {
    const res = await request(app).post("/v1/recordings").send({ recordingId: REC, key: KEY.toString("base64") });
    expect(res.status).toBe(401);
  });

  test("creates an owner-scoped record with the key, a 30-day expiry and the caller's own SOS", async () => {
    const res = await start("mom", { sosId: "sos1" });
    expect(res.status).toBe(201);
    const d = readDoc(`emergency_recordings/${REC}`)!;
    expect(d.ownerId).toBe("mom");
    expect(d.key).toBe(KEY.toString("base64"));
    expect(d.status).toBe("recording");
    expect(d.trigger).toBe("lockScreen");
    expect(d.sosId).toBe("sos1");
    const days = (d.expireAt.toMillis() - d.startedAt.toMillis()) / 86_400_000;
    expect(days).toBeCloseTo(RECORDING_RETENTION_DAYS, 5);
  });

  test("someone else's SOS id is not linked", async () => {
    await start("mom", { sosId: "sosX" });
    expect(readDoc(`emergency_recordings/${REC}`)!.sosId).toBeNull();
  });

  test("is idempotent for the owner; another user can't take the id", async () => {
    expect((await start()).status).toBe(201);
    expect((await start()).status).toBe(200);
    expect((await start("mallory")).status).toBe(409);
    // A different key for the same id is refused too (never overwritten)
    expect((await start("mom", { key: crypto.randomBytes(32).toString("base64") })).status).toBe(409);
    expect(readDoc(`emergency_recordings/${REC}`)!.ownerId).toBe("mom");
  });

  test("refuses a bad id or key", async () => {
    expect((await start("mom", { recordingId: "../x" })).status).toBe(400);
    expect((await start("mom", { key: crypto.randomBytes(16).toString("base64") })).status).toBe(400);
    expect((await start("mom", { key: 42 })).status).toBe(400);
  });
});

describe("chunks", () => {
  beforeEach(async () => { await start(); });

  test("stores the ciphertext under the owner's path and counts it", async () => {
    const res = await chunk(0);
    expect(res.status).toBe(201);
    const path = recordingChunkPath("mom", REC, 0);
    expect(path).toBe(`recordings/mom/${REC}/000000.enc`);
    const stored = savedFiles.get(path)!;
    expect(stored).toBeDefined();
    // What is stored is not the audio, and decrypts with the recording's key
    expect(stored.includes(AUDIO)).toBe(false);
    expect(open(stored, 0, KEY).equals(AUDIO)).toBe(true);
    await chunk(1);
    const d = readDoc(`emergency_recordings/${REC}`)!;
    expect(d.chunkCount).toBe(2);
    expect(d.durationMs).toBe(20_000);
    const chunks = listDocs(`emergency_recordings/${REC}/audio_chunks`);
    expect(chunks.map((c) => c.data.seq).sort()).toEqual([0, 1]);
    expect(chunks[0].data.expireAt.toMillis()).toBe(d.expireAt.toMillis());
  });

  test("a retried chunk is not counted twice", async () => {
    expect((await chunk(3)).status).toBe(201);
    const again = await chunk(3);
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    expect(readDoc(`emergency_recordings/${REC}`)!.chunkCount).toBe(1);
  });

  test("only the owner uploads", async () => {
    expect((await chunk(0, "sarah")).status).toBe(403);
    expect((await chunk(0, "mallory")).status).toBe(403);
    expect(savedFiles.size).toBe(0);
  });

  test("unknown recording 404, bad input 400, oversized 413", async () => {
    const res = await as("mom").post(`/v1/recordings/AAAAAAAA-0000/chunks`, { seq: 0, data: seal(AUDIO, 0).toString("base64") });
    expect(res.status).toBe(404);
    expect((await chunk(-1)).status).toBe(400);
    expect((await chunk(MAX_CHUNKS)).status).toBe(400);
    expect((await chunk(0, "mom", { sha256: "00" })).status).toBe(400);
    expect((await chunk(0, "mom", { data: Buffer.from("tiny").toString("base64") })).status).toBe(400);
    const big = Buffer.alloc(MAX_CHUNK_BYTES + 1, 1).toString("base64");
    expect((await chunk(0, "mom", { data: big, sha256: undefined })).status).toBe(413);
  });

  test("finish: owner only", async () => {
    expect((await as("sarah").post(`/v1/recordings/${REC}/finish`)).status).toBe(403);
    expect((await as("mom").post(`/v1/recordings/${REC}/finish`, { endedAt: new Date().toISOString() })).status).toBe(200);
    expect(readDoc(`emergency_recordings/${REC}`)!.status).toBe("finished");
  });
});

describe("list and playback (tenancy)", () => {
  beforeEach(async () => {
    await start();
    await chunk(0);
    await chunk(1);
  });

  test("the owner lists their own; the list never carries the key", async () => {
    const res = await as("mom").get("/v1/recordings");
    expect(res.status).toBe(200);
    expect(res.body.recordings).toHaveLength(1);
    expect(res.body.recordings[0]).toMatchObject({ id: REC, ownerId: "mom", chunkCount: 2 });
    expect(JSON.stringify(res.body)).not.toContain(KEY.toString("base64"));
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  test("a guardian with emergency audio on lists and plays", async () => {
    const list = await as("sarah").get("/v1/recordings?personId=mom");
    expect(list.status).toBe(200);
    expect(list.body.recordings.map((r: { id: string }) => r.id)).toEqual([REC]);
    const play = await as("sarah").get(`/v1/recordings/${REC}/playback`);
    expect(play.status).toBe(200);
    expect(play.body.key).toBe(KEY.toString("base64"));
    expect(play.body.chunks.map((c: { seq: number }) => c.seq)).toEqual([0, 1]);
    expect(play.body.chunks[0].url).toMatch(/^https:\/\//);
    expect(play.headers["cache-control"]).toBe("no-store");
    // The key opens the stored chunk
    const stored = savedFiles.get(recordingChunkPath("mom", REC, 1))!;
    expect(open(stored, 1, Buffer.from(play.body.key, "base64")).equals(AUDIO)).toBe(true);
  });

  test("permission off → 403 (switch, missing map, revoked link, stranger)", async () => {
    for (const uid of ["lily", "owen", "kai", "mallory"]) {
      expect({ uid, status: (await as(uid).get("/v1/recordings?personId=mom")).status }).toEqual({ uid, status: 403 });
      expect({ uid, status: (await as(uid).get(`/v1/recordings/${REC}/playback`)).status }).toEqual({ uid, status: 403 });
    }
  });

  test("switching the permission off takes access away at once", async () => {
    expect((await as("sarah").get(`/v1/recordings/${REC}/playback`)).status).toBe(200);
    seed("guardian_links/sarah_mom", { ...readDoc("guardian_links/sarah_mom")!,
      permissions: { ...readDoc("guardian_links/sarah_mom")!.permissions, canHearEmergencyAudio: false } });
    expect((await as("sarah").get(`/v1/recordings/${REC}/playback`)).status).toBe(403);
    expect((await as("sarah").get("/v1/recordings?personId=mom")).status).toBe(403);
  });

  test("an expired recording (TTL not yet run) is hidden", async () => {
    seed(`emergency_recordings/${REC}`, { ...readDoc(`emergency_recordings/${REC}`)!, expireAt: ts(Date.now() - 1000) });
    expect((await as("mom").get("/v1/recordings")).body.recordings).toEqual([]);
    expect((await as("mom").get(`/v1/recordings/${REC}/playback`)).status).toBe(404);
  });

  test("a guardian sees only the person they look after", async () => {
    seed("emergency_recordings/OTHER-REC-0001", { ownerId: "mallory", status: "finished", startedAt: ts(Date.now()),
      expireAt: ts(Date.now() + 86_400_000), key: "x" });
    const res = await as("sarah").get("/v1/recordings?personId=mom");
    expect(res.body.recordings.map((r: { id: string }) => r.id)).toEqual([REC]);
    expect((await as("sarah").get("/v1/recordings/OTHER-REC-0001/playback")).status).toBe(403);
    expect((await as("mom").get("/v1/recordings/OTHER-REC-0001/playback")).status).toBe(403);
  });
});

describe("delete", () => {
  const DAY = 86_400_000;
  /** Mom's SOS is over: a recording may be deleted */
  const resolveSos = () => seed("sos_events/sos1", { ...readDoc("sos_events/sos1")!, status: "resolved", resolvedAt: ts(Date.now()) });

  beforeEach(async () => {
    await start("mom", { sosId: "sos1" });
    await chunk(0);
    seed("users/mom", { displayName: "Mom" });
    seed("users/sarah", { displayName: "Sarah", locale: "en" });
    for (const uid of ["sarah", "lily", "owen", "kai"]) {
      seed(`device_tokens/tok-${uid}`, { userId: uid, token: `tok-${uid}`, environment: "production", platform: "ios" });
    }
  });

  test("a guardian (even with audio on) can't delete", async () => {
    resolveSos();
    expect((await as("sarah").del(`/v1/recordings/${REC}`)).status).toBe(403);
    expect((await as("mallory").del(`/v1/recordings/${REC}`)).status).toBe(403);
    expect(readDoc(`emergency_recordings/${REC}`)!.deletedAt).toBeUndefined();
  });

  test("refused while its SOS is unresolved, or any other SOS of the owner is", async () => {
    const res = await as("mom").del(`/v1/recordings/${REC}`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("sos_active");
    expect(readDoc(`emergency_recordings/${REC}`)!.deletedAt).toBeUndefined();

    // Its own SOS over, but another one is running (as sosTrigger writes it: resolvedAt null)
    resolveSos();
    seed("sos_events/sos2", { protectedPersonId: "mom", status: "active", resolvedAt: null, triggeredAt: ts(Date.now()) });
    expect((await as("mom").del(`/v1/recordings/${REC}`)).status).toBe(409);

    // An SOS nobody closed for over a day no longer holds it; someone else's never did
    seed("sos_events/sos2", { protectedPersonId: "mom", status: "active", resolvedAt: null, triggeredAt: ts(Date.now() - 2 * DAY) });
    seed("sos_events/sosY", { protectedPersonId: "mallory", status: "active", resolvedAt: null, triggeredAt: ts(Date.now()) });
    expect((await as("mom").del(`/v1/recordings/${REC}`)).status).toBe(200);
  });

  test("the owner's delete hides it at once and erases it 24 h later; again is fine", async () => {
    resolveSos();
    const before = Date.now();
    const res = await as("mom").del(`/v1/recordings/${REC}`);
    expect(res.status).toBe(200);
    const d = readDoc(`emergency_recordings/${REC}`)!;
    expect(d.deletedAt).toBeDefined();
    expect(d.purgeAfter.toMillis()).toBeGreaterThanOrEqual(before + DELETE_GRACE_MS);
    expect(d.expireAt.toMillis()).toBeLessThanOrEqual(Date.now() + 2 * DAY);   // TTL backstop

    // Gone for everyone right away
    expect((await as("mom").get("/v1/recordings")).body.recordings).toEqual([]);
    expect((await as("sarah").get("/v1/recordings?personId=mom")).body.recordings).toEqual([]);
    expect((await as("mom").get(`/v1/recordings/${REC}/playback`)).status).toBe(404);
    expect((await as("sarah").get(`/v1/recordings/${REC}/playback`)).status).toBe(404);
    // Takes nothing more (another phone still uploading)
    expect((await chunk(1)).status).toBe(404);
    expect((await as("mom").post(`/v1/recordings/${REC}/finish`, {})).status).toBe(404);
    expect((await as("mom").del(`/v1/recordings/${REC}`)).status).toBe(200);

    // Not before its time…
    expect((await purgeDeletedRecordings(Date.now())).purged).toBe(0);
    expect(readDoc(`emergency_recordings/${REC}`)).toBeDefined();
    // …then the audio, chunks, key and access log go for good
    expect((await purgeDeletedRecordings(Date.now() + DELETE_GRACE_MS + 1000)).purged).toBe(1);
    expect(readDoc(`emergency_recordings/${REC}`)).toBeUndefined();
    expect(listDocs(`emergency_recordings/${REC}/audio_chunks`)).toEqual([]);
    expect([...savedFiles.keys()].filter((k) => k.startsWith("recordings/"))).toEqual([]);
    expect((await as("mom").del(`/v1/recordings/${REC}`)).status).toBe(200);
  });

  test("the purge never erases a recording that wasn't deleted", async () => {
    seed(`emergency_recordings/${REC}`, { ...readDoc(`emergency_recordings/${REC}`)!, purgeAfter: ts(Date.now() - 1000) });
    expect((await purgeDeletedRecordings()).purged).toBe(0);
    expect(readDoc(`emergency_recordings/${REC}`)).toBeDefined();
  });

  test("the guardians who could play it are told who deleted it — only them", async () => {
    resolveSos();
    expect((await as("mom").del(`/v1/recordings/${REC}`)).status).toBe(200);
    const to = sentMessages.map((m) => m.token);
    expect(to).toEqual(["tok-sarah"]);   // not Lily / Owen (audio off), not Kai (revoked)
    expect(JSON.stringify(sentMessages[0].payload)).toContain("Mom deleted an emergency recording");
    expect(sentMessages[0].payload.action ?? sentMessages[0].payload.data?.action).toBe("recording_deleted");
    // A second delete tells nobody again
    sentMessages.length = 0;
    await as("mom").del(`/v1/recordings/${REC}`);
    expect(sentMessages).toEqual([]);
  });
});

describe("late uploads, parts and races", () => {
  const DAY = 86_400_000;

  test("expiry: 30 days from the start, but at least 7 from upload; 30 from upload if already past", () => {
    const now = Date.UTC(2026, 11, 6);
    expect(recordingExpiry(now, now)).toBe(now + RECORDING_RETENTION_DAYS * DAY);
    expect(recordingExpiry(now - 3 * DAY, now)).toBe(now + (RECORDING_RETENTION_DAYS - 3) * DAY);
    expect(recordingExpiry(now - 28 * DAY, now)).toBe(now + LATE_UPLOAD_MIN_DAYS * DAY);
    expect(recordingExpiry(now - 40 * DAY, now)).toBe(now + RECORDING_RETENTION_DAYS * DAY);
  });

  test("a lock-screen video uploaded 10 days late keeps its real start time", async () => {
    const startedAt = new Date(Date.now() - 10 * DAY).toISOString();
    expect((await start("mom", { startedAt })).status).toBe(201);
    const d = readDoc(`emergency_recordings/${REC}`)!;
    expect(d.startedAt.toDate().toISOString()).toBe(startedAt);
    const left = (d.expireAt.toMillis() - Date.now()) / DAY;
    expect(left).toBeGreaterThan(RECORDING_RETENTION_DAYS - 10 - 0.01);
    // …and its end, also in the past, is kept (not "now")
    const endedAt = new Date(Date.now() - 10 * DAY + 60_000).toISOString();
    expect((await as("mom").post(`/v1/recordings/${REC}/finish`, { endedAt })).status).toBe(200);
    expect(readDoc(`emergency_recordings/${REC}`)!.endedAt.toDate().toISOString()).toBe(endedAt);
  });

  test("one older than the retention keeps its real start and gets 30 days from upload", async () => {
    const startedAt = new Date(Date.now() - 45 * DAY).toISOString();
    await start("mom", { startedAt });
    const d = readDoc(`emergency_recordings/${REC}`)!;
    expect(d.startedAt.toDate().toISOString()).toBe(startedAt);
    expect((d.expireAt.toMillis() - Date.now()) / DAY).toBeCloseTo(RECORDING_RETENTION_DAYS, 1);
    // A list doesn't drop it as expired
    expect((await as("mom").get("/v1/recordings")).body.recordings).toHaveLength(1);
  });

  test("a start time over a year back or in the future is a clock gone wrong: now", async () => {
    for (const startedAt of [new Date(Date.now() - 400 * DAY).toISOString(), new Date(Date.now() + DAY).toISOString()]) {
      resetFakeAdmin();
      const before = Date.now();
      await start("mom", { startedAt });
      expect(readDoc(`emergency_recordings/${REC}`)!.startedAt.toMillis()).toBeGreaterThanOrEqual(before);
    }
  });

  test("two requests racing for one seq can't overwrite each other: the stored object is what's recorded", async () => {
    await start();
    // Another request already wrote the object (a re-seal: other nonce, other bytes)…
    const first = seal(AUDIO, 0);
    const firstSha = crypto.createHash("sha256").update(first).digest("hex");
    const path = recordingChunkPath("mom", REC, 0);
    await require("firebase-admin").storage().bucket().file(path).save(first, { metadata: { metadata: { sha256: firstSha } } });
    // …this one loses the race: no overwrite, and the chunk record describes what is stored
    expect((await chunk(0)).status).toBe(201);
    expect(savedFiles.get(path)!.equals(first)).toBe(true);
    expect(savedMetadata.get(path)!.sha256).toBe(firstSha);
    const c = readDoc(`emergency_recordings/${REC}/audio_chunks/0`)!;
    expect(c.sha256).toBe(firstSha);
    expect(c.bytes).toBe(first.length);
  });

  test("video parts carry the segment's part count to playback; nonsense counts are refused", async () => {
    const VID = "0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D";
    await as("mom").post("/v1/recordings", { recordingId: VID, key: KEY.toString("base64"), kind: "video", trigger: "lockScreen" });
    const send = (seq: number, parts: unknown) => {
      const data = seal(AUDIO, seq, VID);
      return as("mom").post(`/v1/recordings/${VID}/chunks`, { seq, kind: "video", parts, durationMs: 0, data: data.toString("base64") });
    };
    expect((await send(0, 2)).status).toBe(201);
    expect((await send(VIDEO_PARTS_PER_SEGMENT, 0)).status).toBe(400);
    expect((await send(VIDEO_PARTS_PER_SEGMENT, VIDEO_PARTS_PER_SEGMENT + 1)).status).toBe(400);
    expect((await send(VIDEO_PARTS_PER_SEGMENT + 3, 2)).status).toBe(400);   // part 3 of 2
    expect((await send(VIDEO_PARTS_PER_SEGMENT, 1.5)).status).toBe(400);
    // Audio has no parts
    await start();
    expect((await chunk(0, "mom", { parts: 1 })).status).toBe(400);
    const play = await as("mom").get(`/v1/recordings/${VID}/playback`);
    expect(play.body.chunks.map((c: { seq: number; parts?: number }) => [c.seq, c.parts])).toEqual([[0, 2]]);
  });
});

describe("playback links and the access log", () => {
  beforeEach(async () => {
    await start();
    await chunk(0);
    seed("users/sarah", { displayName: "Sarah" });
  });

  test("links live 5 minutes", async () => {
    const before = Date.now();
    const play = await as("mom").get(`/v1/recordings/${REC}/playback`);
    const until = Date.parse(play.body.linksExpireAt);
    expect(until).toBeGreaterThanOrEqual(before + PLAYBACK_LINK_MS - 1000);
    expect(until).toBeLessThanOrEqual(Date.now() + PLAYBACK_LINK_MS);
    expect(PLAYBACK_LINK_MS).toBe(5 * 60 * 1000);
  });

  test("a guardian's playback is logged; the owner sees who and how often, nobody else does", async () => {
    // The owner's own playback isn't logged
    await as("mom").get(`/v1/recordings/${REC}/playback`);
    expect(listDocs(`emergency_recordings/${REC}/${ACCESS_LOG}`)).toEqual([]);

    await as("sarah").get(`/v1/recordings/${REC}/playback`);
    // A refetch for fresh links minutes later is the same listening
    await as("sarah").get(`/v1/recordings/${REC}/playback`);
    const log = listDocs(`emergency_recordings/${REC}/${ACCESS_LOG}`).map((e) => e.data);
    expect(log).toHaveLength(2);
    expect(log.every((e) => e.uid === "sarah" && e.name === "Sarah")).toBe(true);

    // Another listening, after the dedupe window
    const d = readDoc(`emergency_recordings/${REC}`)!;
    seed(`emergency_recordings/${REC}`, { ...d, plays: { sarah: { ...d.plays.sarah, lastAt: ts(Date.now() - 3_600_000) } } });
    await as("sarah").get(`/v1/recordings/${REC}/playback`);

    const mine = (await as("mom").get("/v1/recordings")).body.recordings[0];
    expect(mine.playedBy).toEqual([expect.objectContaining({ name: "Sarah", count: 2 })]);
    expect((await as("mom").get(`/v1/recordings/${REC}/playback`)).body.recording.playedBy).toHaveLength(1);
    // A guardian's list doesn't show who else listened
    const theirs = (await as("sarah").get("/v1/recordings?personId=mom")).body.recordings[0];
    expect(theirs.playedBy).toBeUndefined();
    expect((await as("sarah").get(`/v1/recordings/${REC}/playback`)).body.recording.playedBy).toBeUndefined();
  });
});

describe("video", () => {
  const VID = "0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D";
  /** A "movie" bigger than one chunk, split the way the phone splits it */
  const MOVIE = crypto.randomBytes(MAX_CHUNK_BYTES + 200_000);
  const PART = MAX_CHUNK_BYTES - 32 * 1024;
  const parts = [MOVIE.subarray(0, PART), MOVIE.subarray(PART)];

  const startVideo = (uid = "mom", body: object = {}) =>
    as(uid).post("/v1/recordings", { recordingId: VID, key: KEY.toString("base64"), startedAt: new Date().toISOString(),
      trigger: "lockScreen", kind: "video", ...body });
  const part = (segment: number, index: number, plain: Buffer, extra: object = {}) => {
    const seq = segment * VIDEO_PARTS_PER_SEGMENT + index;
    const data = seal(plain, seq, VID);
    return as("mom").post(`/v1/recordings/${VID}/chunks`, {
      seq, segment, kind: "video", durationMs: index === 0 ? 10_000 : 0, data: data.toString("base64"),
      sha256: crypto.createHash("sha256").update(data).digest("hex"), ...extra,
    });
  };

  test("old documents and requests without a kind are audio", async () => {
    await start();
    expect(readDoc(`emergency_recordings/${REC}`)!.kind).toBe("audio");
    seed("emergency_recordings/OLD-REC-00001", { ownerId: "mom", status: "finished", startedAt: ts(Date.now()),
      expireAt: ts(Date.now() + 86_400_000), key: KEY.toString("base64") });
    const list = await as("mom").get("/v1/recordings");
    expect(list.body.recordings.find((r: { id: string }) => r.id === "OLD-REC-00001").kind).toBe("audio");
    expect((await as("mom").get("/v1/recordings/OLD-REC-00001/playback")).body.kind).toBe("audio");
  });

  test("registers a video recording; an unknown kind is refused; the kind can't change", async () => {
    expect((await startVideo("mom", { kind: "photo" })).status).toBe(400);
    expect((await startVideo()).status).toBe(201);
    expect(readDoc(`emergency_recordings/${VID}`)!.kind).toBe("video");
    expect((await startVideo()).status).toBe(200);
    // Same id and key, but as audio: not the same recording
    expect((await startVideo("mom", { kind: "audio" })).status).toBe(409);
  });

  test("parts bigger than an audio chunk count are stored per seq with their segment; playback reassembles", async () => {
    await startVideo();
    expect((await part(0, 0, parts[0])).status).toBe(201);
    expect((await part(0, 1, parts[1])).status).toBe(201);
    expect((await part(1, 0, AUDIO)).status).toBe(201);
    // A retried part is not counted twice
    expect((await part(0, 1, parts[1])).status).toBe(200);
    const d = readDoc(`emergency_recordings/${VID}`)!;
    expect(d.chunkCount).toBe(3);
    expect(d.durationMs).toBe(20_000);

    const play = await as("sarah").get(`/v1/recordings/${VID}/playback`);
    expect(play.status).toBe(200);
    expect(play.body.kind).toBe("video");
    expect(play.body.recording.kind).toBe("video");
    const chunks = play.body.chunks as { seq: number; segment: number }[];
    expect(chunks.map((c) => [c.seq, c.segment])).toEqual([[0, 0], [1, 0], [VIDEO_PARTS_PER_SEGMENT, 1]]);
    // Joining segment 0's parts (each opened with its own seq) gives the movie back
    const key = Buffer.from(play.body.key, "base64");
    const segment0 = Buffer.concat(chunks.filter((c) => c.segment === 0)
      .map((c) => open(savedFiles.get(recordingChunkPath("mom", VID, c.seq))!, c.seq, key, VID)));
    expect(segment0.equals(MOVIE)).toBe(true);
  });

  test("seq, segment and kind must agree with the recording", async () => {
    await startVideo();
    await start(); // REC is audio
    // segment must be seq ÷ 64
    expect((await part(2, 0, AUDIO, { segment: 1 })).status).toBe(400);
    expect((await part(0, 0, AUDIO, { segment: -1 })).status).toBe(400);
    // beyond the video range
    expect((await part(0, 0, AUDIO, { seq: MAX_VIDEO_SEQ, segment: undefined })).status).toBe(400);
    // a "video" part sent to an audio recording (would borrow the bigger video bucket)
    const data = seal(AUDIO, 5);
    expect((await as("mom").post(`/v1/recordings/${REC}/chunks`, { seq: 5, kind: "video", data: data.toString("base64") })).status).toBe(400);
    // an audio recording still stops at its own limit even though video seqs go higher
    expect((await chunk(MAX_CHUNKS)).status).toBe(400);
    // an audio-kind part sent to a video recording
    expect((await part(0, 0, AUDIO, { kind: "audio" })).status).toBe(400);
  });

  test("a video stops taking parts at the size cap", async () => {
    await startVideo();
    seed(`emergency_recordings/${VID}`, { ...readDoc(`emergency_recordings/${VID}`)!, chunkCount: MAX_VIDEO_CHUNKS });
    expect((await part(0, 0, AUDIO)).status).toBe(413);
  });

  test("tenancy and delete are the same as audio", async () => {
    await startVideo();
    await part(0, 0, parts[0]);
    for (const uid of ["lily", "owen", "kai", "mallory"]) {
      expect((await as(uid).get(`/v1/recordings/${VID}/playback`)).status).toBe(403);
    }
    expect((await as("sarah").del(`/v1/recordings/${VID}`)).status).toBe(403);
    seed("sos_events/sos1", { ...readDoc("sos_events/sos1")!, resolvedAt: ts(Date.now()) });
    expect((await as("mom").del(`/v1/recordings/${VID}`)).status).toBe(200);
    expect((await as("sarah").get(`/v1/recordings/${VID}/playback`)).status).toBe(404);
    await purgeDeletedRecordings(Date.now() + DELETE_GRACE_MS + 1000);
    expect([...savedFiles.keys()].filter((k) => k.startsWith(`recordings/mom/${VID}/`))).toEqual([]);
  });

  test("video parts have their own, bigger rate bucket", () => {
    expect(RATE_LIMITS.recordingVideoChunk.maxRequests).toBeGreaterThan(RATE_LIMITS.recordingChunk.maxRequests);
    expect(RATE_LIMITS.recordingVideoChunk.windowMs).toBe(60_000);
  });
});
