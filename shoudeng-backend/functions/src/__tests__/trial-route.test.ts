/**
 * Free trial on GET /v1/payment/subscription: shown on the free plan only, never when a
 * family member pays for this account, and never when the family's plan can't be read.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("../services/bigquery", () => ({ insertConsentAudit: jest.fn(async () => undefined) }));

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, readDoc, tokenFor, FakeTimestamp } from "./helpers/fakeAdmin";
import * as household from "../services/household";

const DAY = 86400_000;
const app = express();
app.use(express.json());
app.use("/v1/payment", require("../routes/payment").default);
const get = (uid: string) =>
  request(app).get("/v1/payment/subscription").set("Authorization", `Bearer ${tokenFor(uid)}`);
const pay = (uid: string) => seed(`subscriptions/${uid}`, {
  userId: uid, planId: "family", status: "active", appleProductId: "com.shoudeng.app.family.monthly",
  currentPeriodStart: FakeTimestamp.now(),
  currentPeriodEnd: FakeTimestamp.fromDate(new Date(Date.now() + 30 * DAY)),
});

beforeEach(() => {
  resetFakeAdmin();
  jest.restoreAllMocks();
});

it("a new free account sees its days left; an old one ends", async () => {
  seed("users/new", { displayName: "New", trialStartedAt: FakeTimestamp.fromDate(new Date(Date.now() - 3600_000)) });
  seed("users/old", { displayName: "Old", trialStartedAt: FakeTimestamp.fromDate(new Date(Date.now() - 4 * DAY)) });
  expect((await get("new")).body.trial).toMatchObject({ days: 3, daysLeft: 3, expired: false });
  expect((await get("old")).body.trial).toMatchObject({ daysLeft: 0, expired: true });
});

it("an account from before the trial starts it now", async () => {
  seed("users/legacy", { displayName: "Legacy" });
  expect((await get("legacy")).body.trial).toMatchObject({ daysLeft: 3, expired: false });
  expect(readDoc("users/legacy")?.trialStartedAt).toBeDefined();
});

it("no trial for a payer, or someone a family member pays for", async () => {
  const ended = FakeTimestamp.fromDate(new Date(Date.now() - 10 * DAY));
  seed("users/sarah", { trialStartedAt: ended });
  seed("users/mom", { trialStartedAt: ended });
  seed("guardian_links/l1", { guardianId: "sarah", protectedPersonId: "mom", status: "active" });
  pay("sarah");
  expect((await get("sarah")).body.trial).toBeNull();
  const mom = await get("mom");
  expect(mom.body.household.planId).toBe("family");
  expect(mom.body.trial).toBeNull();
});

it("no trial when the family's plan can't be read (never a wrong 'ended')", async () => {
  seed("users/mom", { trialStartedAt: FakeTimestamp.fromDate(new Date(Date.now() - 10 * DAY)) });
  jest.spyOn(household, "householdSummary").mockRejectedValueOnce(new Error("firestore down"));
  const res = await get("mom");
  expect(res.status).toBe(200);
  expect(res.body.trial).toBeNull();
});

it("no trial for the App Review account", async () => {
  seed("users/review", { trialExempt: true, trialStartedAt: FakeTimestamp.fromDate(new Date(Date.now() - 10 * DAY)) });
  expect((await get("review")).body.trial).toBeNull();
});
