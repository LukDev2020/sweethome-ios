/**
 * Family feed photo links (audit 2026-12-05, C4): the expiry is bucketed to the
 * hour and each object's signed link is reused within that hour, so a feed refresh
 * no longer signs (IAM signBlob) every photo again and the phone's image cache hits.
 */
const mockSign = jest.fn(async (opts: { expires: number }) => [`https://signed.example/x?exp=${opts.expires}`]);
jest.mock("firebase-admin", () => {
  const fake = require("./helpers/fakeAdmin").fakeAdminModule;
  return {
    ...fake,
    storage: () => ({ bucket: () => ({ name: "test-bucket", file: () => ({ getSignedUrl: mockSign }) }) }),
  };
});
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, ts, tokenFor } from "./helpers/fakeAdmin";
import { familyMediaExpiry, __clearSignedFamilyMedia } from "../routes/family";

const app = express();
app.use(express.json());
app.use("/v1/family", require("../routes/family").default);
const feed = (uid: string) => request(app).get("/v1/family/posts").set("Authorization", `Bearer ${tokenFor(uid)}`);

const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  resetFakeAdmin();
  __clearSignedFamilyMedia();
  mockSign.mockClear();
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active" });
  seed("family_posts/p1", {
    authorId: "mom", authorName: "Mom", text: "hi", commentCount: 0, createdAt: ts(Date.now()),
    mediaURLs: ["https://storage.googleapis.com/test-bucket/family/mom/1.jpg", "https://storage.googleapis.com/test-bucket/family/mom/2.jpg"],
  });
});

it("expiry: end of the current hour + 24 h, the same for the whole hour", () => {
  const t = Date.UTC(2026, 11, 5, 10, 0, 0);
  expect(familyMediaExpiry(t)).toBe(t + HOUR + 24 * HOUR);
  expect(familyMediaExpiry(t + 59 * 60 * 1000)).toBe(t + HOUR + 24 * HOUR);
  expect(familyMediaExpiry(t + HOUR)).toBe(t + 2 * HOUR + 24 * HOUR);
});

it("each photo is signed once per hour, whoever loads the feed", async () => {
  const first = await feed("sarah");
  expect(first.status).toBe(200);
  expect(mockSign).toHaveBeenCalledTimes(2);
  const urls = first.body.posts?.[0]?.mediaURLs ?? first.body[0]?.mediaURLs;
  expect(urls).toHaveLength(2);
  const again = await feed("mom");
  expect(again.status).toBe(200);
  expect(mockSign).toHaveBeenCalledTimes(2);
  expect(mockSign.mock.calls[0][0].expires).toBe(familyMediaExpiry());
});

it("a new hour signs again (new expiry)", async () => {
  const now = jest.spyOn(Date, "now");
  const t = Date.UTC(2026, 11, 5, 10, 30, 0);
  now.mockReturnValue(t);
  await feed("sarah");
  now.mockReturnValue(t + HOUR);
  await feed("sarah");
  expect(mockSign).toHaveBeenCalledTimes(4);
  now.mockRestore();
});
