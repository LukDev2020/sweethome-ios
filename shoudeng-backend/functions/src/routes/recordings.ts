import { Router, Request, Response } from "express";
import * as admin from "firebase-admin";
import * as crypto from "crypto";
import { authMiddleware } from "../middleware/auth";
import { createRateLimiter, RATE_LIMITS } from "../middleware/rateLimit";
import { guardianAccess, linkAllows } from "../services/access";
import { sendPushToUser } from "../services/push";
import { Lang, userLang } from "../services/locale";
import { deliverableTo } from "../services/synthetic";

/**
 * Emergency recordings, audio or video (lock screen, Shortcut, or automatically
 * during an SOS; video from the lock-screen camera or the in-app camera).
 *
 * The phone records ~10 s AAC chunks, encrypts each one with AES-256-GCM under a key
 * it generated for that recording (additional data "rec:<recordingId>:<seq>", so a
 * chunk can't be swapped into another recording or position), and uploads it as soon
 * as it is written — evidence that already left the phone survives the phone being
 * taken. Offline, chunks wait on the phone (still encrypted) and go later.
 *
 * Threat model (what the encryption is for, and what it is not):
 *  - Protects against: a leaked / mis-scoped Storage object or signed link, a bucket
 *    misconfiguration, backups of the bucket. Storage holds ciphertext only; the key
 *    lives in Firestore (`emergency_recordings/{id}.key`), a different service with
 *    default-deny client rules, and is handed out only by GET …/playback to the owner
 *    or a guardian with an active link and permissions.canHearEmergencyAudio === true.
 *  - Does NOT protect against: someone with server / project admin access (the
 *    server holds the key so guardians can listen without the owner's phone), or a
 *    compromised authorized device. This is "encrypted at rest + access-checked
 *    key release", not end-to-end encryption.
 *  - Playback links are signed for 5 minutes (the phone asks again for fresh links
 *    when one expires mid-playback); the key travels only over TLS in the playback
 *    response (Cache-Control: no-store) and is never in a list response.
 *  - A key once released can't be taken back. What the owner gets instead: an access
 *    log — every playback by someone else is recorded (`access_log` subcollection,
 *    and a per-person count on the recording), and the owner's list says "played by
 *    Sarah, 2 times".
 *
 * Video (`kind: "video"`): the phone records ~10 s movie segments. A segment is
 * bigger than one chunk, so it is split into parts of at most MAX_CHUNK_BYTES, each
 * sealed on its own exactly like an audio chunk (its own seq in the AAD). Chunk seq =
 * segment × VIDEO_PARTS_PER_SEGMENT + part, and every chunk carries its `segment`;
 * playback returns `segment` per chunk and the phone joins a segment's parts back
 * into one playable movie file. Audio chunks are their own segment (segment = seq).
 * Video recorded on the lock screen (camera capture extension, no network) is
 * uploaded the next time the app runs; in-app video uploads as it records.
 * Same keys, same tenancy (owner + canHearEmergencyAudio), same retention.
 *
 * Retention: 30 days. Each document carries `expireAt` (Firestore TTL policy on
 * emergency_recordings and audio_chunks, see firestore.indexes.json and
 * docs/ops/GEN2-MIGRATION.md); Storage objects under recordings/ are removed by a
 * bucket lifecycle rule (storage-lifecycle.json) — expired recordings are also hidden
 * from list / playback straight away, whatever the TTL lag. A recording that reaches
 * the server late (a lock-screen video uploaded days later, a phone offline) keeps
 * its real start time; its retention then runs at least 7 days from upload, and 30
 * days from upload if it is already older than the retention (`recordingExpiry`).
 *
 * Deleting (owner only, after Face ID / passcode on the phone) is refused while an
 * SOS of the owner is unresolved (409 `sos_active`: evidence of a running emergency
 * stays). Otherwise the recording is hidden at once (`deletedAt`), the guardians who
 * could play it are told, and it is erased 24 h later (`purgeAfter`, scheduled
 * purgeDeletedRecordings; `expireAt` shortened to 48 h as the TTL backstop). Account
 * erasure deletes them all.
 */

const router = Router();
const db = admin.firestore();

export const RECORDINGS = "emergency_recordings";
export const AUDIO_CHUNKS = "audio_chunks";
export const RECORDINGS_PREFIX = "recordings/";
export const RECORDING_RETENTION_DAYS = 30;
/** JSON body limit for /v1/recordings (mounted in app.ts ahead of the global 100 kB parser). */
export const RECORDING_JSON_LIMIT = "1mb";
/** One encrypted chunk: ~10 s of 32 kbit/s AAC is ~40 kB; generous for 64 kbit/s and longer chunks. */
export const MAX_CHUNK_BYTES = 512 * 1024;
/** 3 hours of 10 s chunks */
export const MAX_CHUNKS = 1080;
/** Video: a segment is split into at most this many parts (seq = segment × this + part). */
export const VIDEO_PARTS_PER_SEGMENT = 64;
/** Video: 1 hour of 10 s segments (the phone stops at 30 minutes). */
export const MAX_VIDEO_SEGMENTS = 360;
export const MAX_VIDEO_SEQ = MAX_VIDEO_SEGMENTS * VIDEO_PARTS_PER_SEGMENT;
/** Video: at most this many parts per recording (~1.5 GB of ciphertext). */
export const MAX_VIDEO_CHUNKS = 3000;
export const RECORDING_KINDS = ["audio", "video"] as const;
export type RecordingKind = (typeof RECORDING_KINDS)[number];
const MAX_CHUNK_MS = 60_000;
/** Signed playback links live this long (the phone refetches /playback when one expires). */
export const PLAYBACK_LINK_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A deleted recording is erased for good this long after the owner deleted it. */
export const DELETE_GRACE_MS = DAY_MS;
/** …and the TTL backstop, should the purge not have run. */
const DELETE_TTL_BACKSTOP_MS = 2 * DAY_MS;
/** A recording that reaches the server late still stays at least this long. */
export const LATE_UPLOAD_MIN_DAYS = 7;
/** A start time further back than this is a clock gone wrong (or forged): "now". */
const MAX_START_AGE_MS = 365 * DAY_MS;
/** An SOS older than this counts as over even if nobody closed it (as ttlCleanup's STALE_SOS_HOURS). */
const SOS_STALE_MS = DAY_MS;
/** Plays by the same person within this long count once ("played 2 times"). */
const PLAY_DEDUPE_MS = 10 * 60 * 1000;
export const ACCESS_LOG = "access_log";
const TRIGGERS = new Set(["manual", "lockScreen", "sos", "shortcut"]);

/** Client-generated recording ids (UUIDs): safe as a document id and a path segment. */
const RECORDING_ID = /^[A-Za-z0-9-]{8,64}$/;

/** Documents written before video existed have no kind: audio. */
export function recordingKind(data: FirebaseFirestore.DocumentData | undefined): RecordingKind {
  return data?.kind === "video" ? "video" : "audio";
}

/** Highest seq + 1 a recording of this kind accepts. */
export function maxSeq(kind: RecordingKind): number {
  return kind === "video" ? MAX_VIDEO_SEQ : MAX_CHUNKS;
}
const SAFE_UID = /^[A-Za-z0-9_-]{1,128}$/;

export function recordingChunkPath(ownerId: string, recordingId: string, seq: number): string {
  if (!SAFE_UID.test(ownerId) || !RECORDING_ID.test(recordingId) || !Number.isInteger(seq) || seq < 0) {
    throw new Error("invalid recording path");
  }
  return `${RECORDINGS_PREFIX}${ownerId}/${recordingId}/${String(seq).padStart(6, "0")}.enc`;
}

/**
 * A time from the phone, in the past (up to `maxAgeMs`) or at most 10 minutes ahead
 * (clock skew); anything else is `fallback`. Retention never depends on it alone
 * (see recordingExpiry), so an old start time is kept: lock-screen video is uploaded
 * only after the phone is unlocked, maybe days later.
 */
function parseDate(v: unknown, fallback: Date, maxAgeMs = MAX_START_AGE_MS, notBefore?: number): Date {
  if (typeof v !== "string") return fallback;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return fallback;
  const now = Date.now();
  if (d.getTime() > now + 10 * 60 * 1000 || d.getTime() < now - maxAgeMs) return fallback;
  if (notBefore !== undefined && d.getTime() < notBefore) return fallback;
  return d;
}

/**
 * When a recording expires: 30 days after it started — but one that reaches the
 * server late keeps at least LATE_UPLOAD_MIN_DAYS from now, and one already older than
 * the retention gets the full 30 days from upload (its start time stays the real one).
 */
export function recordingExpiry(startedMs: number, nowMs: number): number {
  const fromStart = startedMs + RECORDING_RETENTION_DAYS * DAY_MS;
  if (fromStart <= nowMs) return nowMs + RECORDING_RETENTION_DAYS * DAY_MS;
  return Math.max(fromStart, nowMs + LATE_UPLOAD_MIN_DAYS * DAY_MS);
}

const iso = (v: unknown): string | null =>
  v && typeof (v as FirebaseFirestore.Timestamp).toDate === "function"
    ? (v as FirebaseFirestore.Timestamp).toDate().toISOString()
    : null;

function expired(data: FirebaseFirestore.DocumentData, now = Date.now()): boolean {
  const exp = data.expireAt as FirebaseFirestore.Timestamp | undefined;
  return !!exp && exp.toMillis() <= now;
}

/** Who (other than the owner) played it, newest first — shown to the owner only. */
function playedBy(d: FirebaseFirestore.DocumentData) {
  const plays = (d.plays ?? {}) as Record<string, { name?: unknown; count?: unknown; lastAt?: unknown }>;
  return Object.values(plays)
    .map((p) => ({
      name: typeof p.name === "string" ? p.name : null,
      count: typeof p.count === "number" ? p.count : 0,
      lastAt: iso(p.lastAt),
    }))
    .filter((p) => p.count > 0)
    .sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? ""));
}

/** What a list shows: never the key. `forOwner`: with who played it. */
function summary(id: string, d: FirebaseFirestore.DocumentData, forOwner = false) {
  return {
    id,
    ownerId: d.ownerId,
    kind: recordingKind(d),
    status: d.status,
    trigger: d.trigger,
    sosId: d.sosId ?? null,
    startedAt: iso(d.startedAt),
    endedAt: iso(d.endedAt),
    chunkCount: d.chunkCount ?? 0,
    durationMs: d.durationMs ?? 0,
    bytes: d.bytes ?? 0,
    expireAt: iso(d.expireAt),
    ...(forOwner && { playedBy: playedBy(d) }),
  };
}

/** The owner, or a guardian the owner lets hear emergency audio. */
async function mayListen(uid: string, ownerId: string): Promise<boolean> {
  if (uid === ownerId) return true;
  return (await guardianAccess(uid, ownerId)).can("audio");
}

/** Cloud Storage "412 Precondition Failed": the object already exists. */
function preconditionFailed(error: unknown): boolean {
  const e = error as { code?: unknown; status?: unknown } | null;
  return e?.code === 412 || e?.status === 412 || e?.code === "412";
}

/** An SOS of the owner still unresolved (the one the recording belongs to, or any). */
async function sosUnresolved(ownerId: string, sosId: unknown, now = Date.now()): Promise<boolean> {
  const open = (d: FirebaseFirestore.DocumentData | undefined) => {
    if (!d || d.resolvedAt || d.protectedPersonId !== ownerId) return false;
    const at = d.triggeredAt as FirebaseFirestore.Timestamp | undefined;
    return !at || typeof at.toMillis !== "function" || now - at.toMillis() < SOS_STALE_MS;
  };
  if (typeof sosId === "string" && sosId.length > 0 && sosId.length <= 128 && !sosId.includes("/")) {
    if (open((await db.collection("sos_events").doc(sosId).get()).data())) return true;
  }
  const snap = await db.collection("sos_events")
    .where("protectedPersonId", "==", ownerId)
    .where("resolvedAt", "==", null)
    .limit(10)
    .get();
  return snap.docs.some((d) => open(d.data()));
}

const DELETE_COPY: Record<Lang, { title: string; body: (name: string) => string; someone: string }> = {
  en: { title: "Recording deleted", body: (n) => `${n} deleted an emergency recording.`, someone: "Your family member" },
  zh: { title: "录制已删除", body: (n) => `${n}删除了一段紧急录制。`, someone: "你的家人" },
  "zh-Hant": { title: "錄製已刪除", body: (n) => `${n}刪除了一段緊急錄製。`, someone: "你的家人" },
  fr: { title: "Enregistrement supprimé", body: (n) => `${n} a supprimé un enregistrement d'urgence.`, someone: "Votre proche" },
  ja: { title: "記録が削除されました", body: (n) => `${n}が緊急記録を削除しました。`, someone: "ご家族" },
};

/** "Mom deleted a recording" to every guardian who could play it. Never throws. */
async function notifyGuardiansOfDeletion(ownerId: string, recordingId: string): Promise<number> {
  try {
    const [owner, links] = await Promise.all([
      db.collection("users").doc(ownerId).get(),
      db.collection("guardian_links").where("protectedPersonId", "==", ownerId).where("status", "==", "active").get(),
    ]);
    const name = owner.data()?.displayName;
    let sent = 0;
    for (const link of links.docs) {
      const d = link.data();
      const guardianId = d.guardianId;
      if (typeof guardianId !== "string" || !linkAllows(d, "audio") || !deliverableTo(ownerId, guardianId, "recording deleted")) continue;
      const copy = DELETE_COPY[userLang((await db.collection("users").doc(guardianId).get()).data())] ?? DELETE_COPY.en;
      const who = typeof name === "string" && name.trim() ? name.trim() : copy.someone;
      await sendPushToUser(guardianId, {
        notification: { title: copy.title, body: copy.body(who) },
        data: { action: "recording_deleted", recordingId, personId: ownerId },
      }, "recording deleted");
      sent += 1;
    }
    return sent;
  } catch (error) {
    console.error("[Recordings] delete notice failed:", (error as Error).message);
    return 0;
  }
}

/** A playback by someone other than the owner: the access log and the per-person count. */
async function recordPlay(ref: FirebaseFirestore.DocumentReference, rec: FirebaseFirestore.DocumentData, uid: string) {
  try {
    const now = Date.now();
    const prev = (rec.plays ?? {})[uid] as { lastAt?: FirebaseFirestore.Timestamp } | undefined;
    const counts = !prev?.lastAt || typeof prev.lastAt.toMillis !== "function" || now - prev.lastAt.toMillis() > PLAY_DEDUPE_MS;
    const user = (await db.collection("users").doc(uid).get()).data();
    const name = typeof user?.displayName === "string" ? user.displayName : null;
    const at = admin.firestore.Timestamp.fromMillis(now);
    await ref.collection(ACCESS_LOG).add({ uid, name, at, counted: counts, expireAt: rec.expireAt ?? null });
    if (!SAFE_UID.test(uid)) return;
    await ref.update({
      [`plays.${uid}.name`]: name,
      [`plays.${uid}.lastAt`]: at,
      ...(counts && { [`plays.${uid}.count`]: admin.firestore.FieldValue.increment(1) }),
    });
  } catch (error) {
    console.error("[Recordings] access log failed:", (error as Error).message);
  }
}

router.use(authMiddleware);

/**
 * POST /v1/recordings — start (register) a recording.
 * Body: { recordingId, key (base64, 32 bytes), startedAt (ISO), trigger, sosId?, kind? ("audio" | "video", default audio) }
 * Idempotent: the same owner registering the same id with the same key gets 200.
 */
router.post("/", createRateLimiter(RATE_LIMITS.general), async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { recordingId, key, startedAt, trigger, sosId, kind } = req.body ?? {};
  if (typeof recordingId !== "string" || !RECORDING_ID.test(recordingId)) {
    res.status(400).json({ error: "Invalid recordingId" });
    return;
  }
  if (kind !== undefined && kind !== null && !RECORDING_KINDS.includes(kind)) {
    res.status(400).json({ error: "kind must be audio or video" });
    return;
  }
  const recKind: RecordingKind = kind === "video" ? "video" : "audio";
  const keyBytes = typeof key === "string" ? Buffer.from(key, "base64") : Buffer.alloc(0);
  if (keyBytes.length !== 32) {
    res.status(400).json({ error: "key must be 32 bytes (base64)" });
    return;
  }
  if (!SAFE_UID.test(uid)) {
    res.status(400).json({ error: "Invalid user" });
    return;
  }

  try {
    // An SOS id is kept only if it is the caller's own SOS
    let linkedSOS: string | null = null;
    if (typeof sosId === "string" && sosId.length > 0 && sosId.length <= 128 && !sosId.includes("/")) {
      const sos = await db.collection("sos_events").doc(sosId).get();
      if (sos.exists && sos.data()?.protectedPersonId === uid) linkedSOS = sosId;
    }
    const now = Date.now();
    const started = parseDate(startedAt, new Date(now));
    const expireAt = admin.firestore.Timestamp.fromMillis(recordingExpiry(started.getTime(), now));
    const ref = db.collection(RECORDINGS).doc(recordingId);
    const keyB64 = keyBytes.toString("base64");

    const outcome = await db.runTransaction(async (t) => {
      const existing = await t.get(ref);
      if (existing.exists) {
        const d = existing.data()!;
        return d.ownerId === uid && d.key === keyB64 && recordingKind(d) === recKind ? "same" : "taken";
      }
      t.set(ref, {
        ownerId: uid,
        kind: recKind,
        status: "recording",
        trigger: TRIGGERS.has(trigger) ? trigger : "manual",
        sosId: linkedSOS,
        startedAt: admin.firestore.Timestamp.fromDate(started),
        createdAt: admin.firestore.Timestamp.fromMillis(now),
        endedAt: null,
        chunkCount: 0,
        durationMs: 0,
        bytes: 0,
        key: keyB64,
        keyAlg: "AES-256-GCM",
        expireAt,
      });
      return "created";
    });

    if (outcome === "taken") {
      res.status(409).json({ error: "Recording id already in use" });
      return;
    }
    res.status(outcome === "created" ? 201 : 200).json({ recordingId, expireAt: expireAt.toDate().toISOString() });
  } catch (error) {
    console.error("[Recordings] start error:", (error as Error).message);
    res.status(500).json({ error: "Failed to start recording" });
  }
});

/**
 * Video parts come much faster than audio chunks (a 10 s segment is several parts,
 * and a lock-screen clip is uploaded all at once after unlocking), so they have
 * their own, bigger bucket. The phone says `kind: "video"` on a video part; a
 * recording whose kind doesn't match is refused below, so the video bucket can't be
 * used for audio.
 */
const audioChunkLimiter = createRateLimiter(RATE_LIMITS.recordingChunk);
const videoChunkLimiter = createRateLimiter(RATE_LIMITS.recordingVideoChunk);
function chunkLimiter(req: Request, res: Response, next: () => void) {
  return (req.body?.kind === "video" ? videoChunkLimiter : audioChunkLimiter)(req, res, next);
}

/**
 * POST /v1/recordings/:id/chunks — one encrypted chunk.
 * Body: { seq, durationMs, data (base64 ciphertext: nonce ‖ ciphertext ‖ tag), sha256? (hex of data),
 *         kind? (must match the recording; "video" for video parts), segment? (video: seq ÷ 64),
 *         parts? (video: how many parts the segment has; playback leaves out a segment missing any) }
 * A chunk already stored answers 200 (the phone retried after a lost response). Two
 * requests racing for the same seq can't overwrite each other: the object is written
 * only if none exists (ifGenerationMatch 0); the loser records what is stored.
 */
router.post("/:id/chunks", chunkLimiter, async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { id } = req.params;
  const { seq, durationMs, data, sha256, kind, segment, parts } = req.body ?? {};
  if (!RECORDING_ID.test(id) || !Number.isInteger(seq) || seq < 0 || seq >= MAX_VIDEO_SEQ) {
    res.status(400).json({ error: "Invalid recording or seq" });
    return;
  }
  if (segment !== undefined && segment !== null && (!Number.isInteger(segment) || segment < 0 || segment > seq)) {
    res.status(400).json({ error: "Invalid segment" });
    return;
  }
  if (parts !== undefined && parts !== null && (!Number.isInteger(parts) || parts < 1 || parts > VIDEO_PARTS_PER_SEGMENT
      || seq % VIDEO_PARTS_PER_SEGMENT >= parts)) {
    res.status(400).json({ error: "Invalid parts" });
    return;
  }
  if (typeof data !== "string" || data.length === 0) {
    res.status(400).json({ error: "Missing data" });
    return;
  }
  const bytes = Buffer.from(data, "base64");
  // AES-GCM: 12-byte nonce + 16-byte tag around at least one byte
  if (bytes.length < 29) {
    res.status(400).json({ error: "Missing data" });
    return;
  }
  if (bytes.length > MAX_CHUNK_BYTES) {
    res.status(413).json({ error: "Chunk too large", maxBytes: MAX_CHUNK_BYTES });
    return;
  }
  const digest = crypto.createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== undefined && (typeof sha256 !== "string" || sha256.toLowerCase() !== digest)) {
    res.status(400).json({ error: "sha256 does not match" });
    return;
  }
  const ms = typeof durationMs === "number" && Number.isFinite(durationMs)
    ? Math.round(Math.min(Math.max(durationMs, 0), MAX_CHUNK_MS)) : 0;

  try {
    const ref = db.collection(RECORDINGS).doc(id);
    const doc = await ref.get();
    if (!doc.exists) {
      res.status(404).json({ error: "Recording not found" });
      return;
    }
    const rec = doc.data()!;
    if (rec.ownerId !== uid) {
      res.status(403).json({ error: "Not your recording" });
      return;
    }
    if (rec.deletedAt) {
      // The owner deleted it (on another phone): nothing more is taken
      res.status(404).json({ error: "Recording not found" });
      return;
    }
    const recKind = recordingKind(rec);
    if ((kind !== undefined && kind !== null && kind !== recKind) || seq >= maxSeq(recKind)
        || (parts !== undefined && parts !== null && recKind !== "video")) {
      res.status(400).json({ error: "Invalid recording or seq" });
      return;
    }
    const seg = recKind === "video" ? Math.floor(seq / VIDEO_PARTS_PER_SEGMENT) : seq;
    if (segment !== undefined && segment !== null && segment !== seg) {
      res.status(400).json({ error: "Invalid segment" });
      return;
    }
    // (Video) one chunk doc per part; the collection keeps its old name for the TTL policy
    const chunkRef = ref.collection(AUDIO_CHUNKS).doc(String(seq));
    if ((await chunkRef.get()).exists) {
      res.status(200).json({ seq, duplicate: true });
      return;
    }

    if (recKind === "video" && (rec.chunkCount ?? 0) >= MAX_VIDEO_CHUNKS) {
      res.status(413).json({ error: "Recording too large", maxChunks: MAX_VIDEO_CHUNKS });
      return;
    }

    const path = recordingChunkPath(uid, id, seq);
    const file = admin.storage().bucket().file(path);
    // What is stored at this position (normally what we were sent)
    let storedDigest = digest;
    let storedBytes = bytes.length;
    try {
      await file.save(bytes, {
        contentType: "application/octet-stream",
        metadata: { metadata: { recordingId: id, seq: String(seq), sha256: digest } },
        // Never overwrite: a concurrent retry of the same seq (possibly sealed again
        // with another nonce) must not replace the object another request recorded
        preconditionOpts: { ifGenerationMatch: 0 },
      });
    } catch (error) {
      if (!preconditionFailed(error)) throw error;
      const [meta] = await file.getMetadata();
      const shaStored = (meta?.metadata as Record<string, unknown> | undefined)?.sha256;
      if (typeof shaStored === "string") storedDigest = shaStored;
      const size = Number(meta?.size);
      if (Number.isFinite(size) && size > 0) storedBytes = size;
    }

    const created = await db.runTransaction(async (t) => {
      if ((await t.get(chunkRef)).exists) return false;
      t.set(chunkRef, {
        seq,
        segment: seg,
        ...(typeof parts === "number" && { parts }),
        path,
        bytes: storedBytes,
        durationMs: ms,
        sha256: storedDigest,
        createdAt: admin.firestore.Timestamp.now(),
        // The chunk goes with its recording
        expireAt: rec.expireAt ?? admin.firestore.Timestamp.fromMillis(Date.now() + RECORDING_RETENTION_DAYS * DAY_MS),
      });
      t.update(ref, {
        chunkCount: admin.firestore.FieldValue.increment(1),
        durationMs: admin.firestore.FieldValue.increment(ms),
        bytes: admin.firestore.FieldValue.increment(storedBytes),
        lastChunkAt: admin.firestore.Timestamp.now(),
      });
      return true;
    });
    res.status(created ? 201 : 200).json({ seq, ...(!created && { duplicate: true }) });
  } catch (error) {
    console.error("[Recordings] chunk error:", (error as Error).message);
    res.status(500).json({ error: "Failed to store chunk" });
  }
});

/**
 * POST /v1/recordings/:id/finish — the recording stopped. Body: { endedAt? }
 */
router.post("/:id/finish", createRateLimiter(RATE_LIMITS.general), async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { id } = req.params;
  if (!RECORDING_ID.test(id)) {
    res.status(400).json({ error: "Invalid recording" });
    return;
  }
  try {
    const ref = db.collection(RECORDINGS).doc(id);
    const doc = await ref.get();
    if (!doc.exists) {
      res.status(404).json({ error: "Recording not found" });
      return;
    }
    const rec = doc.data()!;
    if (rec.ownerId !== uid) {
      res.status(403).json({ error: "Not your recording" });
      return;
    }
    if (rec.deletedAt) {
      res.status(404).json({ error: "Recording not found" });
      return;
    }
    // Not before it started (a late upload's end can be days ago)
    const startedMs = typeof rec.startedAt?.toMillis === "function" ? rec.startedAt.toMillis() : undefined;
    const endedAt = parseDate(req.body?.endedAt, new Date(), MAX_START_AGE_MS, startedMs);
    await ref.update({ status: "finished", endedAt: admin.firestore.Timestamp.fromDate(endedAt) });
    res.json({ success: true });
  } catch (error) {
    console.error("[Recordings] finish error:", (error as Error).message);
    res.status(500).json({ error: "Failed to finish recording" });
  }
});

/**
 * GET /v1/recordings?personId= — the caller's own recordings, or (personId) those of
 * someone who lets the caller hear emergency audio. Newest first, at most 50.
 */
router.get("/", async (req: Request, res: Response) => {
  const uid = req.uid!;
  const personId = typeof req.query.personId === "string" && req.query.personId.length > 0 ? req.query.personId : uid;
  try {
    if (!(await mayListen(uid, personId))) {
      res.status(403).json({ error: "Not allowed to hear this person's recordings" });
      return;
    }
    const snap = await db.collection(RECORDINGS)
      .where("ownerId", "==", personId)
      .orderBy("startedAt", "desc")
      .limit(50)
      .get();
    const now = Date.now();
    const recordings = snap.docs
      .filter((d) => !expired(d.data(), now) && !d.data().deletedAt)
      .map((d) => summary(d.id, d.data(), uid === personId));
    res.set("Cache-Control", "no-store");
    res.json({ recordings });
  } catch (error) {
    console.error("[Recordings] list error:", (error as Error).message);
    res.status(500).json({ error: "Failed to list recordings" });
  }
});

/**
 * GET /v1/recordings/:id/playback — the key and a 5-minute signed link per chunk,
 * for the owner or a guardian with canHearEmergencyAudio. A playback by anyone but
 * the owner is written to the access log the owner sees.
 */
router.get("/:id/playback", createRateLimiter(RATE_LIMITS.general), async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { id } = req.params;
  if (!RECORDING_ID.test(id)) {
    res.status(400).json({ error: "Invalid recording" });
    return;
  }
  try {
    const ref = db.collection(RECORDINGS).doc(id);
    const doc = await ref.get();
    const rec = doc.data();
    const gone = !rec || expired(rec) || !!rec.deletedAt;
    if (gone || !(await mayListen(uid, rec!.ownerId))) {
      res.status(gone ? 404 : 403).json({ error: "Recording not available" });
      return;
    }
    const recKind = recordingKind(rec);
    const chunksSnap = await ref.collection(AUDIO_CHUNKS).orderBy("seq", "asc")
      .limit(recKind === "video" ? MAX_VIDEO_CHUNKS : MAX_CHUNKS).get();
    const bucket = admin.storage().bucket();
    const expires = Date.now() + PLAYBACK_LINK_MS;
    const chunks = await Promise.all(chunksSnap.docs.map(async (c) => {
      const d = c.data();
      const [url] = await bucket.file(d.path).getSignedUrl({ action: "read", expires });
      return {
        seq: d.seq,
        // Audio: each chunk is its own file. Video: the parts of one movie segment share it.
        segment: typeof d.segment === "number" ? d.segment : d.seq,
        ...(typeof d.parts === "number" && { parts: d.parts }),
        durationMs: d.durationMs ?? 0, bytes: d.bytes ?? 0, sha256: d.sha256 ?? null, url,
      };
    }));
    if (uid !== rec.ownerId) {
      console.info(`[Recordings] played by a guardian: ${id}`);
      await recordPlay(ref, rec, uid);
    }
    res.set("Cache-Control", "no-store");
    res.json({
      recording: summary(id, rec, uid === rec.ownerId),
      key: rec.key,
      alg: rec.keyAlg ?? "AES-256-GCM",
      aadFormat: "rec:{recordingId}:{seq}",
      kind: recKind,
      linksExpireAt: new Date(expires).toISOString(),
      chunks,
    });
  } catch (error) {
    console.error("[Recordings] playback error:", (error as Error).message);
    res.status(500).json({ error: "Failed to prepare playback" });
  }
});

/**
 * DELETE /v1/recordings/:id — the owner deletes a recording (audio or video).
 * Refused (409, code "sos_active") while an SOS of the owner is unresolved. Otherwise
 * hidden at once, the guardians who could play it are told, and erased 24 h later
 * (purgeDeletedRecordings). Already deleted or gone: 200.
 */
router.delete("/:id", createRateLimiter(RATE_LIMITS.general), async (req: Request, res: Response) => {
  const uid = req.uid!;
  const { id } = req.params;
  if (!RECORDING_ID.test(id)) {
    res.status(400).json({ error: "Invalid recording" });
    return;
  }
  try {
    const ref = db.collection(RECORDINGS).doc(id);
    const doc = await ref.get();
    if (!doc.exists) {
      res.json({ deleted: true });
      return;
    }
    const rec = doc.data()!;
    if (rec.ownerId !== uid) {
      res.status(403).json({ error: "Only the owner can delete a recording" });
      return;
    }
    if (rec.deletedAt) {
      res.json({ deleted: true, purgeAfter: iso(rec.purgeAfter) });
      return;
    }
    if (await sosUnresolved(uid, rec.sosId)) {
      res.status(409).json({ error: "An SOS is still on: its recordings can't be deleted yet", code: "sos_active" });
      return;
    }
    const now = Date.now();
    const purgeAfter = admin.firestore.Timestamp.fromMillis(now + DELETE_GRACE_MS);
    const backstop = now + DELETE_TTL_BACKSTOP_MS;
    const exp = rec.expireAt as FirebaseFirestore.Timestamp | undefined;
    await ref.update({
      deletedAt: admin.firestore.Timestamp.fromMillis(now),
      purgeAfter,
      expireAt: exp && typeof exp.toMillis === "function" && exp.toMillis() < backstop
        ? exp : admin.firestore.Timestamp.fromMillis(backstop),
    });
    await notifyGuardiansOfDeletion(uid, id);
    res.json({ deleted: true, purgeAfter: purgeAfter.toDate().toISOString() });
  } catch (error) {
    console.error("[Recordings] delete error:", (error as Error).message);
    res.status(500).json({ error: "Failed to delete recording" });
  }
});

export default router;
