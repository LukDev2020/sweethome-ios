/**
 * Retention is cached per instance (accountData.retentionOfUser). A plan change
 * handled on one instance must not leave another instance stamping new check-ins
 * with the free plan's expireAt (TTL would then delete a paying family's history):
 *  - users/{uid}.retentionChangedAt makes every instance drop an older cached answer
 *  - the recompute keeps its marker and runs once more after RETENTION_CACHE_MS
 *
 * Two "instances" = two separately loaded copies of the services (two module
 * caches) over the same fake Firestore.
 */
jest.mock("firebase-admin", () => {
  const g = globalThis as { __fakeAdminModule?: unknown };
  return (g.__fakeAdminModule ??= require("./helpers/fakeAdmin").fakeAdminModule);
});
jest.mock("firebase-admin/firestore", () => {
  const g = globalThis as { __fakeFirestoreSubmodule?: unknown };
  return (g.__fakeFirestoreSubmodule ??= require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
});
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));

import { resetFakeAdmin, seed, readDoc, listDocs, ts, queryLog } from "./helpers/fakeAdmin";
import * as instanceA from "../services/accountData";
import * as recomputeA from "../services/retentionRecompute";

type AccountData = typeof import("../services/accountData");

/** A second instance: its own module copies, so its own retention cache */
function loadInstanceB(): AccountData {
  let mod: AccountData | undefined;
  jest.isolateModules(() => { mod = require("../services/accountData"); });
  return mod!;
}

const DAY = 86400_000;

beforeEach(() => {
  resetFakeAdmin();
  instanceA.__clearRetentionCacheForTests();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

function family() {
  seed("users/mom", { displayName: "Mom" });
  seed("users/sarah", { displayName: "Sarah" });
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active" });
}

describe("retention cache across instances", () => {
  it("is really per instance (the premise)", async () => {
    const b = loadInstanceB();
    expect(b).not.toBe(instanceA);
    family();
    await instanceA.retentionFields("mom", "checkin");
    expect(Object.keys(await b.retentionFields("mom", "checkin"))).toEqual(["expireAt"]);
  });

  it("after Sarah upgrades on instance A, instance B never writes a free expireAt for Mom", async () => {
    const b = loadInstanceB();
    family();
    // Both instances have Mom cached on the free plan
    expect(await instanceA.retentionFields("mom", "checkin")).toHaveProperty("expireAt");
    expect(await b.retentionFields("mom", "checkin")).toHaveProperty("expireAt");

    // Sarah buys the family plan; the purchase is handled on instance A
    await new Promise((r) => setTimeout(r, 2)); // the cached answers are strictly older
    seed("subscriptions/sarah", { userId: "sarah", planId: "family", status: "active", currentPeriodEnd: ts(new Date(Date.now() + 30 * DAY)) });
    await recomputeA.requestRetentionRecompute("sarah");
    expect(readDoc("users/mom")!.retentionChangedAt).toBeDefined();
    expect(readDoc("users/sarah")!.retentionChangedAt).toBeDefined();

    // Instance B, within its 10-minute cache: the paid plan (check-ins kept: no expireAt)
    expect(await b.retentionFields("mom", "checkin")).toEqual({});
    expect(await b.retentionFields("sarah", "checkin")).toEqual({});
    expect(await instanceA.retentionFields("mom", "checkin")).toEqual({});
  });

  it("a doc an instance stamped with the old plan in the gap is fixed by the second pass", async () => {
    family();
    seed("subscriptions/sarah", { userId: "sarah", planId: "family", status: "active", currentPeriodEnd: ts(new Date(Date.now() + 30 * DAY)) });
    await recomputeA.requestRetentionRecompute("sarah");
    // Written meanwhile by an instance that had not seen the change yet
    const t = Date.now();
    seed("checkins/late", { userId: "mom", timestamp: ts(new Date(t)), expireAt: ts(new Date(t + 30 * DAY)) });
    expect(await recomputeA.continuePendingRetentionRecomputes(60_000)).toMatchObject({ done: 0, waiting: 2 });
    expect(readDoc("checkins/late")!.expireAt).toBeDefined();
    const later = () => Date.now() + instanceA.RETENTION_CACHE_MS + 120_000;
    expect(await recomputeA.continuePendingRetentionRecomputes(60_000, later)).toMatchObject({ done: 2, waiting: 0 });
    expect(readDoc("checkins/late")!.expireAt).toBeUndefined();
    expect(listDocs(recomputeA.RETENTION_RECOMPUTE)).toHaveLength(0);
  });

  it("a cache hit costs one user read, no plan queries; an unchanged plan stays cached", async () => {
    const b = loadInstanceB();
    family();
    await b.retentionFields("mom", "checkin");
    seed("subscriptions/sarah", { userId: "sarah", planId: "family", status: "active", currentPeriodEnd: ts(new Date(Date.now() + 30 * DAY)) });
    queryLog.length = 0;
    // No retentionChangedAt stamped (the change was not announced): the cached answer stands
    expect(await b.retentionFields("mom", "checkin")).toHaveProperty("expireAt");
    expect(queryLog).toEqual([]); // no guardian_links query on a hit (single-doc reads aren't logged)
  });
});
