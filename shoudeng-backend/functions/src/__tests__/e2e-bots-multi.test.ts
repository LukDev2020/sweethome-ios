/**
 * Multi-account end-to-end suite: ten bots interacting through the real API in
 * the Firebase emulators (functions + firestore + auth).
 *
 *   Chen family   Mom 秀兰, Dad 建国 (protected) · Sarah (pays Family), Kevin, Lucy (guardians)
 *   Rider crew    Kai (owner), Wei, Ahmed (on shift), Lina (off shift, no off-shift alerts)
 *   Stranger      Eve — in neither group
 *
 * Covers: household seats (free → Family), several guardians per person and several
 * people per guardian, duty-based first alert, acknowledge races between guardians,
 * two SOS at once, crew create/join/limits, crew SOS fan-out (on shift vs off,
 * nearest first), crew responses, watchers, caution spots, leaving, and that nobody
 * outside a family or crew can read or act on it.
 *
 * Run (same setup as e2e-bots): the file name matches --testPathPattern e2e-bots.
 */
import request from "supertest";
import * as admin from "firebase-admin";

const API_BASE = process.env.API_BASE || "http://localhost:5001/sweethome-d1edd/us-central1/api";

type Bot = { uid: string; name: string; phone: string; role: "guardian" | "protected" };
const bot = (uid: string, name: string, phone: string, role: Bot["role"]): Bot => ({ uid: `multi-${uid}`, name, phone, role });

const MOM = bot("mom", "秀兰", "+8613810000001", "protected");
const DAD = bot("dad", "建国", "+8613810000002", "protected");
const SARAH = bot("sarah", "Sarah", "+14165550101", "guardian");
const KEVIN = bot("kevin", "Kevin", "+8613910000003", "guardian");
const LUCY = bot("lucy", "Lucy", "+33600000004", "guardian");
const KAI = bot("kai", "Kai", "+61400000001", "protected");
const WEI = bot("wei", "Wei", "+61400000002", "protected");
const AHMED = bot("ahmed", "Ahmed", "+61400000003", "protected");
const LINA = bot("lina", "Lina", "+61400000004", "protected");
const EVE = bot("eve", "Eve", "+15550000666", "protected");
const ALL = [MOM, DAD, SARAH, KEVIN, LUCY, KAI, WEI, AHMED, LINA, EVE];

function b64(o: unknown) { return Buffer.from(JSON.stringify(o)).toString("base64url"); }
function fakeIdToken(b: Bot) {
  return `${b64({ alg: "none", typ: "JWT" })}.${b64({ uid: b.uid, user_id: b.uid, phone_number: b.phone, sub: b.uid })}.sig`;
}
function token(uid: string) {
  return `${b64({ alg: "none", typ: "JWT" })}.${b64({ uid, type: "access", exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
}
function as(b: Bot) {
  const auth = (r: request.Test) => r.set("Authorization", `Bearer ${token(b.uid)}`);
  return {
    get: (p: string) => auth(request(API_BASE).get(p)),
    post: (p: string) => auth(request(API_BASE).post(p)),
    put: (p: string) => auth(request(API_BASE).put(p)),
  };
}

function db() {
  if (!admin.apps.length) admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT || "sweethome-d1edd" });
  return admin.firestore();
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Poll a Firestore doc until `ok` holds (triggers run in the background) */
async function waitForDoc(path: string, ok: (d: FirebaseFirestore.DocumentData) => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  let last: FirebaseFirestore.DocumentData | undefined;
  while (Date.now() < end) {
    last = (await db().doc(path).get()).data();
    if (last && ok(last)) return last;
    await sleep(400);
  }
  return last;
}

/** Guardian `g` invites, `p` accepts (the API path the app uses) */
async function link(g: Bot, p: Bot) {
  const invite = await as(g).post("/v1/invite/create").send({ role: "guardian" });
  expect(invite.status).toBe(201);
  return as(p).post("/v1/invite/accept").send({ code: invite.body.code });
}

async function report(b: Bot, latitude: number, longitude: number) {
  const r = await as(b).post("/v1/location/report").send({
    userId: b.uid, latitude, longitude, accuracy: 10, speed: 0, timestamp: new Date().toISOString(),
  });
  expect(r.status).toBe(200);
}

async function sos(b: Bot, latitude: number, longitude: number) {
  const r = await as(b).post("/v1/sos/trigger").send({
    protectedPersonId: b.uid, triggerMethod: "longPress", latitude, longitude, batteryLevel: 60,
  });
  expect(r.status).toBe(201);
  return r.body.sosEventId as string;
}

jest.setTimeout(90_000);

let momSOS = "";
let dadSOS = "";
let kaiSOS = "";
let crewCode = "";

// ---------------------------------------------------------------------------
describe("M1: ten people sign up", () => {
  it("M1.1 everyone gets an account (auth allows 5 a minute per IP, so in two waves)", async () => {
    for (const [i, b] of ALL.entries()) {
      if (i === 5) await sleep(61_000);
      const r = await request(API_BASE).post("/v1/auth/signup")
        .send({ idToken: fakeIdToken(b), displayName: b.name, role: b.role });
      expect(r.status).toBe(201);
    }
    // The family lives in Chengdu time, the crew in Melbourne
    for (const b of [MOM, DAD]) expect((await as(b).put("/v1/user/me").send({ timeZone: "Asia/Shanghai", cityName: "成都" })).status).toBe(200);
    for (const b of [KAI, WEI, AHMED, LINA]) expect((await as(b).put("/v1/user/me").send({ timeZone: "Australia/Melbourne", cityName: "Melbourne" })).status).toBe(200);
  }, 150_000);
});

// ---------------------------------------------------------------------------
describe("M2: one family, several guardians, seats", () => {
  it("M2.1 Sarah looks after Mom (free plan: one protected person)", async () => {
    const r = await link(SARAH, MOM);
    expect(r.status).toBe(200);
    expect(r.body.guardianId).toBe(SARAH.uid);
  });

  it("M2.2 Dad can't join Sarah's free household — the seat is taken", async () => {
    const r = await link(SARAH, DAD);
    expect(r.status).toBe(403);
    expect(r.body.limit).toBe("protected");
  });

  it("M2.3 after Sarah buys Family, Dad joins", async () => {
    const now = Date.now();
    await db().collection("subscriptions").doc(SARAH.uid).set({
      userId: SARAH.uid, planId: "family", status: "active", autoRenew: true,
      appleOriginalTransactionId: null, appleProductId: null, cancelledAt: null,
      currentPeriodStart: admin.firestore.Timestamp.fromMillis(now - 86_400_000),
      currentPeriodEnd: admin.firestore.Timestamp.fromMillis(now + 30 * 86_400_000),
      createdAt: admin.firestore.Timestamp.fromMillis(now),
    });
    expect((await link(SARAH, DAD)).status).toBe(200);
  });

  it("M2.4 Kevin and Lucy (free) also guard Mom — Sarah's plan covers the household", async () => {
    expect((await link(KEVIN, MOM)).status).toBe(200);
    expect((await link(LUCY, MOM)).status).toBe(200);
  });

  it("M2.5 Mom sees three guardians; Dad sees only Sarah", async () => {
    const mom = await as(MOM).get("/v1/protected/guardians");
    expect(mom.status).toBe(200);
    expect(mom.body.map((g: any) => g.id).sort()).toEqual([KEVIN.uid, LUCY.uid, SARAH.uid].sort());
    const dad = await as(DAD).get("/v1/protected/guardians");
    expect(dad.body.map((g: any) => g.id)).toEqual([SARAH.uid]);
  });

  it("M2.6 Sarah sees Mom and Dad; Kevin sees only Mom", async () => {
    const names = async (b: Bot) => ((await as(b).get("/v1/guardian/protected-persons")).body as any[]).map((p) => p.displayName ?? p.user?.displayName).sort();
    expect(await names(SARAH)).toEqual([DAD.name, MOM.name].sort());
    expect(await names(KEVIN)).toEqual([MOM.name]);
  });

  it("M2.7 Kevin can see who else looks after Mom; Eve (stranger) cannot", async () => {
    const circle = await as(KEVIN).get(`/v1/guardian/circle?personId=${MOM.uid}`);
    expect(circle.status).toBe(200);
    expect(circle.body.map((g: any) => g.id).sort()).toEqual([KEVIN.uid, LUCY.uid, SARAH.uid].sort());
    expect((await as(EVE).get(`/v1/guardian/circle?personId=${MOM.uid}`)).status).toBe(403);
    expect((await as(EVE).get("/v1/guardian/protected-persons")).body).toEqual([]);
  });

  it("M2.8 a family post reaches the family, not Eve", async () => {
    const post = await as(SARAH).post("/v1/family/posts").send({ text: "妈，今晚我打给你" });
    expect(post.status).toBe(201);
    const seen = async (b: Bot) => ((await as(b).get("/v1/family/posts")).body as any[]).some((p) => p.id === post.body.postId);
    expect(await seen(MOM)).toBe(true);
    expect(await seen(KEVIN)).toBe(true);
    expect(await seen(EVE)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe("M3: duty decides who is woken first; guardians race to acknowledge", () => {
  it("M3.1 Mom puts Kevin on duty all day, Sarah and Lucy on an hour that isn't now", async () => {
    const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hour12: false, timeZone: "Asia/Shanghai" }).format(new Date())) % 24;
    let start = (hour + 3) % 24;
    if (start >= 22) start = 2;
    const offSlot = [{ startHour: start, endHour: start + 1, dayOfWeek: [1, 2, 3, 4, 5, 6, 7] }];
    const put = (guardianId: string, slots: unknown[]) => as(MOM).put("/v1/duty-schedule").send({ guardianId, slots });
    expect((await put(KEVIN.uid, [{ startHour: 0, endHour: 24, dayOfWeek: [1, 2, 3, 4, 5, 6, 7] }])).status).toBe(200);
    expect((await put(SARAH.uid, offSlot)).status).toBe(200);
    expect((await put(LUCY.uid, offSlot)).status).toBe(200);
  });

  it("M3.2 Mom's SOS: the first alert goes to Kevin (on duty) only", async () => {
    momSOS = await sos(MOM, 30.6586, 104.0647);
    const doc = await waitForDoc(`sos_events/${momSOS}`, (d) => Object.keys(d.escalationSent ?? {}).some((k) => k.startsWith("hop1:")));
    const hop1 = Object.keys(doc?.escalationSent ?? {}).filter((k) => k.startsWith("hop1:")).sort();
    expect(hop1).toEqual([`hop1:${KEVIN.uid}`]);
  });

  it("M3.3 all three guardians see the open SOS; Eve doesn't", async () => {
    for (const g of [SARAH, KEVIN, LUCY]) {
      const r = await as(g).get(`/v1/guardian/sos/active?personId=${MOM.uid}`);
      expect(r.status).toBe(200);
      expect(JSON.stringify(r.body)).toContain(momSOS);
    }
    expect((await as(EVE).get(`/v1/guardian/sos/active?personId=${MOM.uid}`)).status).toBe(403);
  });

  it("M3.4 Kevin and Lucy acknowledge at the same moment: exactly one owns it", async () => {
    const [k, l] = await Promise.all([
      as(KEVIN).post("/v1/sos/acknowledge").send({ sosEventId: momSOS }),
      as(LUCY).post("/v1/sos/acknowledge").send({ sosEventId: momSOS }),
    ]);
    expect(k.status).toBe(200);
    expect(l.status).toBe(200);
    expect(k.body.acknowledgedBy).toBe(l.body.acknowledgedBy);
    expect([k.body.alreadyAcknowledged, l.body.alreadyAcknowledged].sort()).toEqual([false, true]);
    const doc = (await db().doc(`sos_events/${momSOS}`).get()).data()!;
    expect([KEVIN.uid, LUCY.uid]).toContain(doc.acknowledgedBy);
  });

  it("M3.5 Eve can't acknowledge or close Mom's SOS", async () => {
    expect((await as(EVE).post("/v1/sos/acknowledge").send({ sosEventId: momSOS })).status).toBe(403);
    expect((await as(EVE).post("/v1/sos/resolve").send({ sosEventId: momSOS, resolution: "guardianConfirmedSafe" })).status).toBe(403);
  });

  it("M3.6 Sarah closes it; a second close changes nothing (200, alreadyResolved)", async () => {
    expect((await as(SARAH).post("/v1/sos/resolve").send({ sosEventId: momSOS, resolution: "guardianConfirmedSafe" })).status).toBe(200);
    const again = await as(LUCY).post("/v1/sos/resolve").send({ sosEventId: momSOS, resolution: "guardianConfirmedSafe" });
    expect(again.status).toBe(200);
    expect(again.body.alreadyResolved).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("M4: Mom and Dad call for help at the same time", () => {
  it("M4.1 two SOS at once stay separate", async () => {
    [momSOS, dadSOS] = await Promise.all([sos(MOM, 30.66, 104.06), sos(DAD, 30.67, 104.07)]);
    expect(momSOS).not.toBe(dadSOS);
  });

  it("M4.2 Sarah (guards both) sees both; Kevin can't act on Dad's", async () => {
    expect(JSON.stringify((await as(SARAH).get(`/v1/guardian/sos/active?personId=${MOM.uid}`)).body)).toContain(momSOS);
    expect(JSON.stringify((await as(SARAH).get(`/v1/guardian/sos/active?personId=${DAD.uid}`)).body)).toContain(dadSOS);
    expect((await as(KEVIN).post("/v1/sos/acknowledge").send({ sosEventId: dadSOS })).status).toBe(403);
  });

  it("M4.3 Dad's first alert goes to Sarah (his only guardian, though off duty for Mom)", async () => {
    // The emulator runs one onSOSCreated at a time: Mom's first SOS (frozen by Kevin's
    // acknowledgement) only lets go at its +30 s step. Production runs each in its own
    // instance, with the every-minute scheduler as the safety net.
    const doc = await waitForDoc(`sos_events/${dadSOS}`, (d) => Object.keys(d.escalationSent ?? {}).some((k) => k.startsWith("hop1:")), 60_000);
    expect(Object.keys(doc?.escalationSent ?? {}).filter((k) => k.startsWith("hop1:"))).toEqual([`hop1:${SARAH.uid}`]);
  });

  it("M4.4 closing Dad's leaves Mom's open", async () => {
    expect((await as(SARAH).post("/v1/sos/resolve").send({ sosEventId: dadSOS, resolution: "guardianConfirmedSafe" })).status).toBe(200);
    const momDoc = (await db().doc(`sos_events/${momSOS}`).get()).data()!;
    expect(momDoc.resolvedAt ?? null).toBeNull();
    expect((await as(MOM).post("/v1/sos/resolve").send({ sosEventId: momSOS, resolution: "protectedCancelled" })).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
describe("M5: a rider crew", () => {
  it("M5.1 Kai creates a crew and gets a code", async () => {
    const r = await as(KAI).post("/v1/crew").send({ name: "Night riders" });
    expect(r.status).toBe(201);
    crewCode = r.body.crew.inviteCode;
    expect(crewCode).toMatch(/^[A-Z0-9]{8}$/);
  });

  it("M5.2 Wei, Ahmed and Lina join; a wrong code and a second crew are refused", async () => {
    for (const b of [WEI, AHMED, LINA]) expect((await as(b).post("/v1/crew/join").send({ code: crewCode })).status).toBe(200);
    expect((await as(EVE).post("/v1/crew/join").send({ code: "ZZZZZZ" })).status).toBe(404);
    expect((await as(KAI).post("/v1/crew").send({ name: "Another" })).status).toBe(409);
    // Joining your own crew again is harmless: still one membership
    expect((await as(WEI).post("/v1/crew/join").send({ code: crewCode })).status).toBe(200);
    // …but a rider in one crew can't join another
    const eves = await as(EVE).post("/v1/crew").send({ name: "Eve's crew" });
    expect(eves.status).toBe(201);
    expect((await as(WEI).post("/v1/crew/join").send({ code: eves.body.crew.inviteCode })).status).toBe(409);
    expect((await as(EVE).post("/v1/crew/leave")).status).toBe(200);
    const view = await as(LINA).get("/v1/crew");
    expect(view.body.crew.members.map((m: any) => m.id).sort()).toEqual([AHMED.uid, KAI.uid, LINA.uid, WEI.uid].sort());
  });

  it("M5.3 Lina turns off alerts while off shift; a bad setting is refused", async () => {
    expect((await as(LINA).put("/v1/crew/prefs").send({ offShiftAlerts: "none" })).status).toBe(200);
    expect((await as(LINA).put("/v1/crew/prefs").send({ alertRadiusKm: 7 })).status).toBe(400);
  });

  it("M5.4 Kai, Wei and Ahmed start shifts; positions show only while on shift", async () => {
    for (const b of [KAI, WEI, AHMED]) expect((await as(b).post("/v1/crew/shift").send({ onShift: true })).status).toBe(200);
    // Melbourne CBD: Kai; Wei ~500 m north; Ahmed ~3 km east; Lina home, off shift
    await report(KAI, -37.8136, 144.9631);
    await report(WEI, -37.8091, 144.9631);
    await report(AHMED, -37.8136, 144.9971);
    await report(LINA, -37.8300, 144.9500);
    const members = (await as(WEI).get("/v1/crew")).body.crew.members as any[];
    const byId = Object.fromEntries(members.map((m) => [m.id, m]));
    expect(byId[KAI.uid].onShift).toBe(true);
    expect(byId[KAI.uid].latitude).not.toBeNull();
    expect(byId[LINA.uid].onShift).toBe(false);
    expect(byId[LINA.uid].latitude).toBeNull();
    expect(byId[KAI.uid].distanceM).toBeGreaterThan(300);
    expect(byId[KAI.uid].distanceM).toBeLessThan(800);
  });

  it("M5.5 watchers must be crew mates or guardians", async () => {
    expect((await as(KAI).post("/v1/crew/shift").send({ onShift: true, watcherIds: [WEI.uid] })).status).toBe(200);
    expect((await as(KAI).post("/v1/crew/shift").send({ onShift: true, watcherIds: [EVE.uid] })).status).toBe(403);
    // Kai watches back Wei, who watches him; not Ahmed, who doesn't
    expect((await as(KAI).post("/v1/crew/watch-back").send({ memberId: WEI.uid })).status).toBe(200);
    expect((await as(KAI).post("/v1/crew/watch-back").send({ memberId: AHMED.uid })).status).toBe(403);
  });

  it("M5.6 Kai's SOS alerts Wei and Ahmed (on shift), nearest first — not Lina", async () => {
    kaiSOS = await sos(KAI, -37.8136, 144.9631);
    const doc = await waitForDoc(`sos_events/${kaiSOS}`, (d) => Array.isArray(d.crewNotified));
    expect(doc?.crewNotified).toEqual([WEI.uid, AHMED.uid]);
  });

  it("M5.7 crew mates see the alert with distance; Eve and Lina's view", async () => {
    const wei = await as(WEI).get("/v1/crew/alerts");
    const alert = (wei.body.alerts as any[]).find((a) => a.sosEventId === kaiSOS);
    expect(alert).toBeDefined();
    expect(alert.riderId).toBe(KAI.uid);
    expect(alert.distanceM).toBeLessThan(800);
    // Lina isn't pushed, but can still open the crew screen and see it
    expect(((await as(LINA).get("/v1/crew/alerts")).body.alerts as any[]).some((a) => a.sosEventId === kaiSOS)).toBe(true);
    expect((await as(EVE).get("/v1/crew/alerts")).body.alerts).toEqual([]);
  });

  it("M5.8 Wei is going, Ahmed can't help; Kai and Eve can't answer", async () => {
    expect((await as(WEI).post("/v1/crew/respond").send({ sosEventId: kaiSOS, response: "going" })).status).toBe(200);
    expect((await as(AHMED).post("/v1/crew/respond").send({ sosEventId: kaiSOS, response: "cant_help" })).status).toBe(200);
    expect((await as(KAI).post("/v1/crew/respond").send({ sosEventId: kaiSOS, response: "going" })).status).toBe(403);
    expect((await as(EVE).post("/v1/crew/respond").send({ sosEventId: kaiSOS, response: "going" })).status).toBe(403);
    expect((await as(WEI).post("/v1/crew/respond").send({ sosEventId: kaiSOS, response: "maybe" })).status).toBe(400);
    const doc = (await db().doc(`sos_events/${kaiSOS}`).get()).data()!;
    expect(doc.crewResponses[WEI.uid].response).toBe("going");
    expect(doc.crewResponses[AHMED.uid].response).toBe("cant_help");
    expect(doc.crewResponses[WEI.uid].distanceM).toBeLessThan(800);
  });

  it("M5.9 Kai ends his SOS; answering it afterwards is refused", async () => {
    expect((await as(KAI).post("/v1/sos/resolve").send({ sosEventId: kaiSOS, resolution: "protectedCancelled" })).status).toBe(200);
    expect((await as(AHMED).post("/v1/crew/respond").send({ sosEventId: kaiSOS, response: "going" })).status).toBe(404);
  });

  it("M5.10 a caution spot is shared with the crew only", async () => {
    const r = await as(WEI).post("/v1/crew/caution").send({ latitude: -37.81, longitude: 144.96, note: "bike lock cut", ttlHours: 2 });
    expect(r.status).toBe(201);
    expect(((await as(AHMED).get("/v1/crew")).body.crew.cautions as any[]).some((c) => c.id === r.body.id)).toBe(true);
    expect((await as(EVE).post("/v1/crew/caution").send({ latitude: -37.81, longitude: 144.96 })).status).toBe(404);
  });

  it("M5.11 Ahmed leaves: no longer in the crew, not alerted next time", async () => {
    expect((await as(AHMED).post("/v1/crew/leave")).status).toBe(200);
    expect((await as(AHMED).get("/v1/crew")).body.crew).toBeNull();
    const second = await sos(KAI, -37.8136, 144.9631);
    const doc = await waitForDoc(`sos_events/${second}`, (d) => Array.isArray(d.crewNotified));
    expect(doc?.crewNotified).toEqual([WEI.uid]);
    expect((await as(KAI).post("/v1/sos/resolve").send({ sosEventId: second, resolution: "protectedCancelled" })).status).toBe(200);
  });
});
