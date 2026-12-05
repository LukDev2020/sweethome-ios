/**
 * A person newly covered by a paying guardian keeps their history: when a guardian
 * link becomes active (invite accepted, watch back started) the person's check-ins,
 * arrival reports and timeline entries written under the free plan get their expireAt
 * recomputed (services/retentionRecompute.ts recomputeRetentionForNewLink).
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("../services/bigquery", () => ({ insertConsentAudit: jest.fn(async () => undefined) }));
jest.mock("../services/fcm", () => ({
  sendFamilyWatchRequest: jest.fn(async () => undefined),
  sendFamilyWatchStarted: jest.fn(async () => undefined),
}));

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, ts, tokenFor, listDocs, fakeDb } from "./helpers/fakeAdmin";
import { __clearRetentionCacheForTests, retentionFields } from "../services/accountData";
import { RETENTION_RECOMPUTE } from "../services/retentionRecompute";
import { offerWatchBack, requestWatchBack, respondWatchBack } from "../services/watchBack";

const DAY = 86400_000;
const HOUR = 3600_000;
const app = express();
app.use(express.json());
app.use("/v1/invite", require("../routes/invite").default);

const user = (id: string, role: string) => seed(`users/${id}`, { displayName: id, avatarInitial: id[0], role });
const pays = (uid: string, planId = "family") =>
  seed(`subscriptions/${uid}`, { userId: uid, planId, status: "active", currentPeriodEnd: ts(new Date(Date.now() + 30 * DAY)) });
const invite = (createdBy: string, inviterRole: string) => seed("invites/i", {
  code: "ABC123", acceptedBy: null, status: "pending", createdBy, inviterRole,
  createdAt: ts(Date.now() - HOUR), expiresAt: ts(Date.now() + HOUR),
});
const accept = (uid: string) =>
  request(app).post("/v1/invite/accept").set("Authorization", `Bearer ${tokenFor(uid)}`).send({ code: "ABC123" });

/** Two docs per retention collection, written under the free plan (expireAt = +30 d) */
function freeDocs(uid: string) {
  for (const c of ["checkins", "arrival_reports", "timeline_entries"]) {
    for (let i = 0; i < 2; i++) {
      const t = Date.now() - (i + 1) * DAY;
      seed(`${c}/${uid}-${i}`, { userId: uid, timestamp: ts(new Date(t)), expireAt: ts(new Date(t + 30 * DAY)) });
    }
  }
}
const withExpire = (uid: string) =>
  ["checkins", "arrival_reports", "timeline_entries"].flatMap((c) => listDocs(c))
    .filter((d) => d.data.userId === uid && d.data.expireAt !== undefined);

beforeEach(() => {
  resetFakeAdmin();
  __clearRetentionCacheForTests();
});
afterEach(() => jest.restoreAllMocks());

describe("invite accepted", () => {
  it("Mom accepting a paying guardian's invite keeps her history; nobody else is touched", async () => {
    user("sarah", "guardian"); user("mom", "protected"); user("stranger", "protected");
    pays("sarah");
    freeDocs("mom"); freeDocs("stranger");
    expect(await retentionFields("mom", "checkin")).toHaveProperty("expireAt");   // cached as free
    invite("sarah", "guardian");
    expect((await accept("mom")).status).toBe(200);
    expect(withExpire("mom")).toHaveLength(0);
    expect(withExpire("stranger")).toHaveLength(6);
    // Only Mom's recompute, kept for its second pass (rerunAfter)
    expect(listDocs(RETENTION_RECOMPUTE).map((d) => [d.id, !!d.data.rerunAfter])).toEqual([["mom", true]]);
    // New docs of Mom are kept too (cache refreshed)
    expect(await retentionFields("mom", "checkin")).toEqual({});
  });

  it("the paying guardian accepting Mom's invite: Mom keeps her history", async () => {
    user("sarah", "guardian"); user("mom", "protected");
    pays("sarah");
    freeDocs("mom");
    invite("mom", "protected");
    expect((await accept("sarah")).status).toBe(200);
    expect(withExpire("mom")).toHaveLength(0);
  });

  it("a free guardian changes nothing (only ever extends)", async () => {
    user("kevin", "guardian"); user("mom", "protected");
    freeDocs("mom");
    invite("kevin", "guardian");
    expect((await accept("mom")).status).toBe(200);
    expect(withExpire("mom").map((d) => d.data.expireAt.toMillis() - d.data.timestamp.toMillis()))
      .toEqual(Array(6).fill(30 * DAY));
  });

  it("a recompute failure never fails the accept (the link stays, ttlCleanup retries)", async () => {
    user("sarah", "guardian"); user("mom", "protected");
    pays("sarah");
    invite("sarah", "guardian");
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const real = fakeDb.collection.bind(fakeDb);
    jest.spyOn(fakeDb, "collection").mockImplementation(((name: string) => {
      if (name === RETENTION_RECOMPUTE) throw new Error("firestore down");
      return real(name);
    }) as typeof fakeDb.collection);
    const res = await accept("mom");
    expect(res.status).toBe(200);
    expect(listDocs("guardian_links").map((d) => d.id)).toEqual(["sarah_mom"]);
  });
});

describe("watch back started", () => {
  beforeEach(() => {
    user("sarah", "guardian"); user("mom", "protected");
    seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active" });
    pays("mom");          // Mom pays: watching Sarah back covers Sarah
    freeDocs("sarah");
  });

  it("offered by the guardian: active at once, the guardian's history is kept", async () => {
    expect(await offerWatchBack("sarah", "mom")).toBe("active");
    expect(withExpire("sarah")).toHaveLength(0);
  });

  it("asked by the person: nothing until the guardian accepts", async () => {
    expect(await requestWatchBack("mom", "sarah")).toBe("pending");
    expect(withExpire("sarah")).toHaveLength(6);
    expect(await respondWatchBack("sarah", "mom", true)).toBe("active");
    expect(withExpire("sarah")).toHaveLength(0);
  });
});
