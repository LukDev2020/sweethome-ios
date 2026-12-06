/**
 * Travel safety advisories: validation, localisation, who gets pushed (current
 * country, preference, freshness), at-most-once delivery, expiry, paging, the
 * arrival path from the location report, and the read API.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));
const mockGeo = { address: "Bangkok" as string | null, country: "TH" as string | null };
jest.mock("../services/geocoding", () => ({
  ...jest.requireActual("../services/geocoding"),
  reverseGeocode: async () => mockGeo.address,
  countryCodeAt: () => mockGeo.country,
}));

import * as fs from "fs";
import * as path from "path";
import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, listDocs, sentMessages, ts, tokenFor, fakeDb, FakeTimestamp } from "./helpers/fakeAdmin";
import { __resetMemoryRateLimits } from "../middleware/rateLimit";
import { __setTaskEnqueuerForTests } from "../services/taskDispatch";
import {
  validateAdvisoryInput, pickLocalized, advisoryLang, advisoryDocId, isAdvisoryActive, advisoryInterruptionLevel, pushBody,
} from "../services/advisoryModel";
import {
  startAdvisoryFanout, runAdvisoryPage, deliverActiveAdvisoriesOnArrival, __clearAdvisoryCache, ADVISORY_PAGE,
  PRESENCE_MAX_AGE_MS, deliveryId,
} from "../services/advisories";
import { ingestAdvisories, AdvisorySource } from "../services/advisorySources";

const app = express();
app.use(express.json());
app.use("/v1/advisories", require("../routes/advisories").default);
app.use("/v1/user", require("../routes/user").default);
app.use("/v1", require("../routes/telemetry").default);

const as = (uid: string) => ({
  get: (p: string) => request(app).get(p).set("Authorization", `Bearer ${tokenFor(uid)}`),
  put: (p: string, body: object) => request(app).put(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
  post: (p: string, body: object) => request(app).post(p).set("Authorization", `Bearer ${tokenFor(uid)}`).send(body),
});

const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();

const validInput = (over: Record<string, unknown> = {}) => ({
  countries: ["th"],
  severity: "warning",
  title: { "zh-Hans": "谨防招聘骗局", en: "Beware of job scams", "zh-Hant": "謹防招聘騙局" },
  body: { "zh-Hans": "不要轻信高薪招聘。", en: "Do not trust well-paid job offers." },
  sourceUrl: "https://th.china-embassy.gov.cn/notice.html",
  issuedAt: new Date(now - DAY).toISOString(),
  expiresAt: new Date(now + 30 * DAY).toISOString(),
  ...over,
});

function seedAdvisory(id: string, over: Record<string, unknown> = {}) {
  seed(`travel_advisories/${id}`, {
    countries: ["TH"],
    severity: "warning",
    title: { "zh-Hans": "谨防招聘骗局", en: "Beware of job scams", "zh-Hant": "謹防招聘騙局" },
    body: { "zh-Hans": "不要轻信高薪招聘。", en: "Do not trust well-paid job offers." },
    sourceUrl: "https://th.china-embassy.gov.cn/notice.html",
    issuedAt: ts(now - DAY),
    expiresAt: ts(now + 30 * DAY),
    status: "active",
    notify: true,
    fanout: { status: "pending" },
    ...over,
  });
}

function seedPerson(uid: string, opts: { country?: string | null; locale?: string; prefs?: Record<string, boolean>; seenAgoMs?: number } = {}) {
  seed(`users/${uid}`, { displayName: uid, locale: opts.locale ?? "zh-Hans", ...(opts.prefs && { notificationPrefs: opts.prefs }) });
  seed(`device_tokens/tok-${uid}`, { userId: uid, token: `tok-${uid}`, environment: "production", platform: "ios" });
  if (opts.country !== null) {
    seed(`user_telemetry/${uid}`, {
      currentCountry: opts.country ?? "TH",
      currentCountryAt: ts(now - 2 * DAY),
      fixAt: ts(now - (opts.seenAgoMs ?? 60_000)),
    });
  }
}

const pushedTo = () => sentMessages.map((m) => m.token.replace(/^tok-/, ""));
const pushFor = (uid: string) => sentMessages.find((m) => m.token === `tok-${uid}`)?.payload;

beforeEach(() => {
  resetFakeAdmin();
  __resetMemoryRateLimits();
  __clearAdvisoryCache();
  __setTaskEnqueuerForTests(null);
  mockGeo.address = "Bangkok";
  mockGeo.country = "TH";
});

// ---------------------------------------------------------------------------
describe("advisory model", () => {
  it("validates and normalises an operator's advisory", () => {
    const v = validateAdvisoryInput(validInput());
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.value.countries).toEqual(["TH"]);
    expect(v.value.notify).toBe(true);
    expect(v.value.issuedAt).toBeInstanceOf(Date);
  });

  it("rejects missing required languages, bad codes, http sources and bad dates", () => {
    const bad = validateAdvisoryInput(validInput({
      countries: ["Thailand"],
      severity: "severe",
      title: { "zh-Hans": "x" },
      body: { en: "y", de: "z" },
      sourceUrl: "http://example.com",
      expiresAt: new Date(now - 2 * DAY).toISOString(),
    }));
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    const all = bad.errors.join("\n");
    expect(all).toMatch(/THAILAND/);
    expect(all).toMatch(/severity/);
    expect(all).toMatch(/title\.en is required/);
    expect(all).toMatch(/body\.zh-Hans is required/);
    expect(all).toMatch(/body\.de: unknown language/);
    expect(all).toMatch(/https/);
    expect(all).toMatch(/expiresAt must be after issuedAt/);
  });

  it("localises with fallbacks: zh-Hant → zh-Hans, fr / ja → en", () => {
    const text = { "zh-Hans": "简体", en: "English" };
    expect(pickLocalized(text, "zh-Hant")).toBe("简体");
    expect(pickLocalized(text, "ja")).toBe("English");
    expect(pickLocalized(text, "fr")).toBe("English");
    expect(pickLocalized({ "zh-Hans": "简体" }, "fr")).toBe("简体");
    expect(pickLocalized({ ...text, ja: "日本語" }, "ja")).toBe("日本語");
    expect(advisoryLang("zh")).toBe("zh-Hans");
    expect(advisoryLang("zh-Hant-HK")).toBe("zh-Hant");
    expect(advisoryLang("zh-TW")).toBe("zh-Hant");
    expect(advisoryLang("ja-JP")).toBe("ja");
    expect(advisoryLang("de")).toBe("en");
  });

  it("gives the same notice the same id (re-running the script creates nothing new)", () => {
    const v = validateAdvisoryInput(validInput()) as { ok: true; value: any };
    expect(advisoryDocId("manual", v.value)).toBe(advisoryDocId("manual", { ...v.value }));
    expect(advisoryDocId("manual", v.value)).not.toBe(advisoryDocId("fcdo", v.value));
    expect(advisoryDocId("manual", { ...v.value, sourceRef: "a" })).toBe(advisoryDocId("manual", { ...v.value, sourceRef: "a", sourceUrl: "https://other" }));
  });

  it("is active only between issue and expiry, and not when withdrawn", () => {
    expect(isAdvisoryActive({ issuedAt: ts(now - DAY), expiresAt: ts(now + DAY) }, now)).toBe(true);
    expect(isAdvisoryActive({ issuedAt: ts(now - DAY), expiresAt: ts(now - 1) }, now)).toBe(false);
    expect(isAdvisoryActive({ issuedAt: ts(now - DAY), expiresAt: ts(now + DAY), status: "withdrawn" }, now)).toBe(false);
    expect(isAdvisoryActive({ issuedAt: ts(now + 3 * DAY), expiresAt: ts(now + 9 * DAY) }, now)).toBe(false);
  });

  it("never uses Critical Alerts; info is passive", () => {
    expect(advisoryInterruptionLevel("critical")).toBe("time-sensitive");
    expect(advisoryInterruptionLevel("warning")).toBe("active");
    expect(advisoryInterruptionLevel("info")).toBe("passive");
    expect([...pushBody("字".repeat(500))].length).toBe(160);
  });

  it("every example file in scripts/advisories/examples is valid", () => {
    const dir = path.resolve(__dirname, "../../scripts/advisories/examples");
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files.length).toBe(4);
    for (const f of files) {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      const v = validateAdvisoryInput(raw, new Date(raw.issuedAt));
      expect({ f, errors: v.ok ? [] : v.errors }).toEqual({ f, errors: [] });
      expect(raw.sourceUrl).toMatch(/^https:\/\//);
    }
  });
});

// ---------------------------------------------------------------------------
describe("ingestAdvisories (operator script)", () => {
  const source = (items: unknown[]): AdvisorySource => ({ id: "manual", fetch: async () => items });
  const opts = { toTimestamp: (d: Date) => FakeTimestamp.fromDate(d) };

  it("dry run writes nothing; --apply creates once; a second run finds it", async () => {
    const dry = await ingestAdvisories(source([validInput()]), fakeDb as any, opts);
    expect(dry.map((i) => i.outcome)).toEqual(["would-create"]);
    expect(listDocs("travel_advisories")).toHaveLength(0);

    const applied = await ingestAdvisories(source([validInput()]), fakeDb as any, { ...opts, apply: true, createdBy: "script:test" });
    expect(applied.map((i) => i.outcome)).toEqual(["created"]);
    const doc = readDoc(`travel_advisories/${applied[0].id}`)!;
    expect(doc).toMatchObject({ countries: ["TH"], status: "active", source: "manual", createdBy: "script:test", fanout: { status: "pending" } });

    const again = await ingestAdvisories(source([validInput()]), fakeDb as any, { ...opts, apply: true });
    expect(again.map((i) => i.outcome)).toEqual(["exists"]);
    expect(listDocs("travel_advisories")).toHaveLength(1);
  });

  it("writes nothing when any item is invalid", async () => {
    const items = await ingestAdvisories(source([validInput(), { countries: [] }]), fakeDb as any, { ...opts, apply: true });
    expect(items.map((i) => i.outcome)).toEqual(["would-create", "invalid"]);
    expect(listDocs("travel_advisories")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
describe("fan-out", () => {
  it("pushes only people whose current country matches, in their language", async () => {
    seedPerson("zh", { locale: "zh-Hans" });
    seedPerson("en", { locale: "en" });
    seedPerson("hant", { locale: "zh-Hant" });
    seedPerson("ja", { locale: "ja" });
    seedPerson("tokyo", { country: "JP" });
    seedPerson("unknown", { country: null });
    seedAdvisory("a1");

    await startAdvisoryFanout("a1");

    expect(pushedTo().sort()).toEqual(["en", "hant", "ja", "zh"]);
    expect(pushFor("zh").aps.alert.title).toBe("谨防招聘骗局");
    expect(pushFor("en").aps.alert.title).toBe("Beware of job scams");
    expect(pushFor("hant").aps.alert.title).toBe("謹防招聘騙局");
    expect(pushFor("hant").aps.alert.body).toBe("不要轻信高薪招聘。"); // no zh-Hant body → Simplified
    expect(pushFor("ja").aps.alert.title).toBe("Beware of job scams");
    expect(pushFor("en")).toMatchObject({
      action: "travel_advisory", advisoryId: "a1", country: "TH",
      aps: { category: "TRAVEL_ADVISORY", "interruption-level": "active" },
    });
    expect(readDoc("travel_advisories/a1")!.fanout).toMatchObject({ status: "done", sentCount: 4, countriesDone: ["TH"] });
    expect(readDoc(`advisory_deliveries/${deliveryId("a1", "en")}`)).toMatchObject({ status: "sent", userId: "en", advisoryId: "a1" });
  });

  it("never pushes the same advisory twice (retried trigger, re-run page, arrival afterwards)", async () => {
    seedPerson("p1");
    seedPerson("p2");
    seedAdvisory("a1");
    await startAdvisoryFanout("a1");
    expect(sentMessages).toHaveLength(2);

    await startAdvisoryFanout("a1"); // status done → nothing
    await runAdvisoryPage({ advisoryId: "a1", country: "TH", after: null, page: 0 }); // duplicate task
    expect(await deliverActiveAdvisoriesOnArrival("p1", "TH")).toBe(0);
    expect(sentMessages).toHaveLength(2);

    // A trigger that crashed mid-way (status running) is retried: still nobody twice
    seed("travel_advisories/a1", { ...readDoc("travel_advisories/a1"), fanout: { status: "running", countriesDone: [] } });
    seedPerson("p3");
    await startAdvisoryFanout("a1");
    expect(pushedTo().sort()).toEqual(["p1", "p2", "p3"]);
  });

  it("does not push expired, withdrawn or notify:false advisories", async () => {
    seedPerson("p1");
    seedAdvisory("old", { expiresAt: ts(now - 1000) });
    seedAdvisory("gone", { status: "withdrawn" });
    seedAdvisory("quiet", { notify: false });
    for (const id of ["old", "gone", "quiet"]) await startAdvisoryFanout(id);
    expect(sentMessages).toHaveLength(0);
    expect(readDoc("travel_advisories/old")!.fanout.status).toBe("skipped");
    expect(readDoc("travel_advisories/quiet")!.fanout.status).toBe("skipped");
    expect(await deliverActiveAdvisoriesOnArrival("p1", "TH")).toBe(0);
  });

  it("an advisory that expires while pages are queued stops pushing", async () => {
    seedPerson("p1");
    seedAdvisory("a1");
    expect(await runAdvisoryPage({ advisoryId: "a1", country: "TH", after: null, page: 0 }, now + 31 * DAY)).toBe(0);
    expect(sentMessages).toHaveLength(0);
  });

  it("respects the advisoryAlerts preference (off = no push, no claim; others still pushed)", async () => {
    seedPerson("off", { prefs: { advisoryAlerts: false } });
    seedPerson("on", { prefs: { advisoryAlerts: true, sosAlerts: false } });
    seedPerson("default");
    seedAdvisory("a1");
    await startAdvisoryFanout("a1");
    expect(pushedTo().sort()).toEqual(["default", "on"]);
    expect(readDoc(`advisory_deliveries/${deliveryId("a1", "off")}`)).toBeUndefined();
  });

  it("skips people whose phone stopped reporting long ago, and bot accounts", async () => {
    seedPerson("fresh", { seenAgoMs: DAY });
    seedPerson("stale", { seenAgoMs: PRESENCE_MAX_AGE_MS + DAY });
    seedPerson("synthbot-1");
    seedAdvisory("a1");
    await startAdvisoryFanout("a1");
    expect(pushedTo()).toEqual(["fresh"]);
  });

  it("covers every country of a multi-country advisory", async () => {
    seedPerson("bkk", { country: "TH" });
    seedPerson("yangon", { country: "MM" });
    seedPerson("paris", { country: "FR" });
    seedAdvisory("a1", { countries: ["TH", "MM"] });
    await startAdvisoryFanout("a1");
    expect(pushedTo().sort()).toEqual(["bkk", "yangon"]);
    expect(readDoc("travel_advisories/a1")!.fanout.status).toBe("done");
  });

  it("pages through a large country, one queued task per page", async () => {
    const n = ADVISORY_PAGE * 2 + 7;
    for (let i = 0; i < n; i++) seedPerson(`u${String(i).padStart(4, "0")}`);
    seedAdvisory("a1");
    const queued: string[] = [];
    __setTaskEnqueuerForTests(async (queue, data, o) => {
      queued.push(`${queue}:${o.id}:${(data as { after: string | null }).after}`);
      return "inline";
    });
    await startAdvisoryFanout("a1");
    expect(queued).toEqual([
      "fanOutAdvisoryPage:advisory:a1:TH:0:null",
      `fanOutAdvisoryPage:advisory:a1:TH:1:u${String(ADVISORY_PAGE - 1).padStart(4, "0")}`,
      `fanOutAdvisoryPage:advisory:a1:TH:2:u${String(ADVISORY_PAGE * 2 - 1).padStart(4, "0")}`,
    ]);
    expect(new Set(pushedTo()).size).toBe(n);
    expect(sentMessages).toHaveLength(n);
    expect(readDoc("travel_advisories/a1")!.fanout).toMatchObject({ status: "done", sentCount: n });
  });
});

// ---------------------------------------------------------------------------
describe("current country from the location report", () => {
  it("takes the country from the geocoder's own answer (no extra lookup)", () => {
    const { countryOfResult } = jest.requireActual("../services/geocoding") as typeof import("../services/geocoding");
    expect(countryOfResult({ address_components: [
      { short_name: "Bangkok", types: ["locality", "political"] },
      { short_name: "th", types: ["country", "political"] },
    ] })).toBe("TH");
    expect(countryOfResult({ address_components: [{ short_name: "Bangkok", types: ["locality"] }] })).toBeNull();
    expect(countryOfResult({})).toBeNull();
  });

  const report = (uid: string, lat = 13.75, lng = 100.5) =>
    as(uid).post("/v1/location/report", { userId: uid, latitude: lat, longitude: lng, timestamp: new Date().toISOString() });

  it("sets currentCountry when it changes and pushes that country's active advisories once", async () => {
    seed("users/trav", { displayName: "T", locale: "en" });
    seed("device_tokens/tok-trav", { userId: "trav", token: "tok-trav", environment: "production" });
    seed("user_telemetry/trav", { currentCountry: "CN", currentCountryAt: ts(now - 10 * DAY) });
    seedAdvisory("a1", { fanout: { status: "done" } });

    expect((await report("trav")).status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(readDoc("user_telemetry/trav")).toMatchObject({ currentCountry: "TH" });
    expect(pushedTo()).toEqual(["trav"]);

    // Moving within the country: no rewrite of currentCountryAt, no second push
    const at = readDoc("user_telemetry/trav")!.currentCountryAt;
    expect((await report("trav", 13.8, 100.6)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(readDoc("user_telemetry/trav")!.currentCountryAt).toEqual(at);
    expect(sentMessages).toHaveLength(1);
  });

  it("leaves currentCountry alone when the lookup finds no country", async () => {
    seed("users/sea", { displayName: "S" });
    seed("user_telemetry/sea", { currentCountry: "JP" });
    mockGeo.address = null;
    mockGeo.country = null;
    expect((await report("sea", 20, 140)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(readDoc("user_telemetry/sea")!.currentCountry).toBe("JP");
  });
});

// ---------------------------------------------------------------------------
describe("GET /v1/advisories", () => {
  beforeEach(() => {
    seed("users/me", { displayName: "Me" });
    seedAdvisory("warn", { severity: "warning", issuedAt: ts(now - 2 * DAY) });
    seedAdvisory("crit", { severity: "critical", issuedAt: ts(now - 5 * DAY) });
    seedAdvisory("old", { expiresAt: ts(now - 1000) });
    seedAdvisory("gone", { status: "withdrawn" });
    seedAdvisory("jp", { countries: ["JP"] });
  });

  it("needs auth and a country code", async () => {
    expect((await request(app).get("/v1/advisories?country=TH")).status).toBe(401);
    expect((await as("me").get("/v1/advisories?country=Thailand")).status).toBe(400);
  });

  it("lists active advisories for a country, most severe first, localised by ?lang", async () => {
    const res = await as("me").get("/v1/advisories?country=th&lang=en");
    expect(res.status).toBe(200);
    expect(res.body.country).toBe("TH");
    expect(res.body.advisories.map((a: { id: string }) => a.id)).toEqual(["crit", "warn"]);
    expect(res.body.advisories[0]).toMatchObject({
      severity: "critical", title: "Beware of job scams", active: true,
      sourceUrl: "https://th.china-embassy.gov.cn/notice.html",
      titles: { "zh-Hans": "谨防招聘骗局", en: "Beware of job scams" },
    });
    expect(typeof res.body.advisories[0].issuedAt).toBe("string");
  });

  it("/current uses the phone's current country", async () => {
    expect((await as("me").get("/v1/advisories/current")).body).toEqual({ country: null, advisories: [] });
    seed("user_telemetry/me", { currentCountry: "JP" });
    const res = await as("me").get("/v1/advisories/current?lang=zh-Hans");
    expect(res.body.country).toBe("JP");
    expect(res.body.advisories.map((a: { id: string }) => a.id)).toEqual(["jp"]);
    expect(res.body.advisories[0].title).toBe("谨防招聘骗局");
  });

  it("/:id returns one advisory (also expired), 404 when withdrawn or missing", async () => {
    expect((await as("me").get("/v1/advisories/old")).body.advisory).toMatchObject({ id: "old", active: false });
    expect((await as("me").get("/v1/advisories/gone")).status).toBe(404);
    expect((await as("me").get("/v1/advisories/nope")).status).toBe(404);
  });
});

describe("PUT /v1/user/notification-preferences", () => {
  it("stores advisoryAlerts without touching other preferences", async () => {
    seed("users/me", { displayName: "Me", notificationPrefs: { sosAlerts: true } });
    expect((await as("me").put("/v1/user/notification-preferences", { advisoryAlerts: false })).status).toBe(200);
    expect(readDoc("users/me")!.notificationPrefs).toEqual({ sosAlerts: true, advisoryAlerts: false });
  });
});
