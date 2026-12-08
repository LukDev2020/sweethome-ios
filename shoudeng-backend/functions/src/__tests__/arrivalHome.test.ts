/**
 * "Tell my family when I get home": the phone posts an arrival report with
 * kind "home". Each guardian gets "got home safely" in their own language (not the
 * place name typed in the sender's language); a tapped report is unchanged.
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn().mockImplementation(() => ({
    query: jest.fn(async () => [[]]),
    createQueryJob: jest.fn(async () => [{ getQueryResults: async () => [[]] }]),
    dataset: () => ({ table: () => ({ insert: jest.fn(async () => undefined) }) }),
  })),
}));

import express from "express";
import request from "supertest";
import { resetFakeAdmin, seed, listDocs, tokenFor, sentMessages } from "./helpers/fakeAdmin";

const app = express();
app.use(express.json());
app.use("/v1/arrival-report", require("../routes/arrival").default);

const post = (uid: string, body: object) =>
  request(app).post("/v1/arrival-report").set({ Authorization: `Bearer ${tokenFor(uid)}` }).send(body);
const alertTo = (token: string) => sentMessages.filter((m) => m.token === token).map((m) => m.payload.aps.alert);

beforeEach(() => {
  resetFakeAdmin();
  sentMessages.length = 0;
  seed("users/mom", { displayName: "秀兰", role: "protected", locale: "zh-Hans" });
  seed("users/kevin", { displayName: "Kevin", role: "guardian", locale: "en" });
  seed("users/sarah", { displayName: "Sarah", role: "guardian", locale: "fr" });
  seed("guardian_links/kevin_mom", { guardianId: "kevin", protectedPersonId: "mom", status: "active" });
  seed("guardian_links/sarah_mom", { guardianId: "sarah", protectedPersonId: "mom", status: "active" });
  seed("device_tokens/t-kevin", { userId: "kevin", token: "tok-kevin", environment: "production" });
  seed("device_tokens/t-sarah", { userId: "sarah", token: "tok-sarah", environment: "production" });
});

describe("arrival report: kind home", () => {
  it("words the push in each guardian's language, without the sender's place name", async () => {
    const res = await post("mom", { kind: "home", placeName: "家", latitude: 30.65, longitude: 104.06 });
    expect(res.status).toBe(201);
    expect(alertTo("tok-kevin")).toEqual([expect.objectContaining({ title: "Home safe", body: "秀兰 got home safely" })]);
    expect(alertTo("tok-sarah")[0].body).toContain("bien rentré");
    expect(alertTo("tok-kevin")[0].body).not.toContain("家");
    expect(sentMessages.every((m) => m.payload.kind === "home")).toBe(true);
    const timeline = listDocs("timeline_entries").map((d) => d.data);
    expect(timeline).toEqual([expect.objectContaining({ type: "arrivalReport", kind: "home", userId: "mom" })]);
  });

  it("a tapped report keeps the place name and the arrival wording", async () => {
    expect((await post("mom", { placeName: "Library" })).status).toBe(201);
    expect(alertTo("tok-kevin")).toEqual([expect.objectContaining({ title: "Arrived", body: "秀兰 arrived safely at Library" })]);
    expect(sentMessages.some((m) => m.payload.kind === "home")).toBe(false);
  });

  it("a place name that is not text is ignored, a long one is cut", async () => {
    expect((await post("mom", { placeName: { evil: true } })).status).toBe(201);
    expect(alertTo("tok-kevin")[0].body).toBe("秀兰 arrived safely");
    sentMessages.length = 0;
    expect((await post("mom", { placeName: "x".repeat(500) })).status).toBe(201);
    expect(alertTo("tok-kevin")[0].body.length).toBeLessThan(140);
  });
});
