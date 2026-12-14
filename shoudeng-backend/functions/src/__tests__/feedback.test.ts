/**
 * Settings → Feedback (POST /v1/feedback): what is kept, the optional screenshot and
 * diagnostic log, the refusals, and that it goes with the account (erase + export).
 */
jest.mock("firebase-admin", () => require("./helpers/fakeAdmin").fakeAdminModule);
jest.mock("firebase-admin/firestore", () => require("./helpers/fakeAdmin").fakeFirestoreSubmodule);
jest.mock("@google-cloud/bigquery", () => ({
  BigQuery: jest.fn(() => ({
    createQueryJob: async () => [{ getQueryResults: async () => [[]] }],
    query: async () => [[]],
  })),
}));

import request from "supertest";
import { resetFakeAdmin, seed, tokenFor, listDocs, savedFiles } from "./helpers/fakeAdmin";
import { app } from "../app";
import { parseFeedback, FEEDBACK_LIMITS } from "../routes/feedback";
import { eraseAccount, exportAccount } from "../services/accountData";

const send = (uid: string, body: unknown) =>
  request(app).post("/v1/feedback").set("Authorization", `Bearer ${tokenFor(uid)}`).send(body as object);

const jpeg = (bytes: number) => {
  const b = Buffer.alloc(bytes, 7);
  b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff;
  return b.toString("base64");
};

beforeEach(() => {
  resetFakeAdmin();
  seed("users/mom", { role: "protected", displayName: "Mom" });
});

it("keeps the message with its category, context and who sent it", async () => {
  const res = await send("mom", {
    category: "bug", message: "  The map is blank  ",
    context: { appVersion: "1.1.0 (81)", os: "iOS 27.2", device: "iPhone18,1", language: "zh-Hans", role: "protected", extra: "x" },
  });
  expect(res.status).toBe(201);
  const docs = listDocs("feedback");
  expect(docs).toHaveLength(1);
  expect(docs[0].id).toBe(res.body.id);
  expect(docs[0].data).toMatchObject({
    userId: "mom", category: "bug", message: "The map is blank", status: "new",
    diagnostics: null, screenshotPath: null,
    context: { appVersion: "1.1.0 (81)", os: "iOS 27.2", device: "iPhone18,1", language: "zh-Hans", role: "protected" },
  });
  expect(docs[0].data.context).not.toHaveProperty("extra");
});

it("a screenshot goes to private storage under the sender; the log is kept as text", async () => {
  const res = await send("mom", { category: "idea", message: "hi", screenshot: jpeg(300_000), diagnostics: "line 1\nline 2" });
  expect(res.status).toBe(201);
  const doc = listDocs("feedback")[0].data;
  expect(doc.screenshotPath).toBe(`feedback/mom/${res.body.id}.jpg`);
  expect(savedFiles.get(doc.screenshotPath as string)?.length).toBe(300_000);
  expect(doc.diagnostics).toBe("line 1\nline 2");
});

it("a 2 MB screenshot (≈2.7 MB base64) passes the route's own body limit", async () => {
  const res = await send("mom", { message: "big", screenshot: jpeg(FEEDBACK_LIMITS.screenshotBytes) });
  expect(res.status).toBe(201);
});

it("refuses: no message, too long, not a JPEG, too large, signed out", async () => {
  expect((await send("mom", { message: "   " })).status).toBe(400);
  expect((await send("mom", { message: "x".repeat(FEEDBACK_LIMITS.message + 1) })).status).toBe(400);
  expect((await send("mom", { message: "x", screenshot: Buffer.from("not a jpeg").toString("base64") })).status).toBe(400);
  expect((await send("mom", { message: "x", screenshot: 42 })).status).toBe(400);
  expect((await send("mom", { message: "x", screenshot: jpeg(FEEDBACK_LIMITS.screenshotBytes + 1) })).status).toBe(413);
  expect((await request(app).post("/v1/feedback").send({ message: "x" })).status).toBe(401);
  expect(listDocs("feedback")).toHaveLength(0);
});

it("an unknown category is kept as other; a long log keeps its newest end", () => {
  const log = "old\n" + "n".repeat(FEEDBACK_LIMITS.diagnostics);
  const parsed = parseFeedback({ category: "rant", message: "m", diagnostics: log });
  expect(parsed.ok && parsed.value.category).toBe("other");
  expect(parsed.ok && parsed.value.diagnostics?.length).toBe(FEEDBACK_LIMITS.diagnostics);
  expect(parsed.ok && parsed.value.diagnostics?.startsWith("old")).toBe(false);
});

it("is in the account's export and deleted with the account (screenshot too)", async () => {
  const res = await send("mom", { message: "export me", screenshot: jpeg(1000) });
  await send("sarah", { message: "not mom's" });
  const exported = await exportAccount("mom") as { feedback?: { message: string }[] };
  expect(exported.feedback?.map((f) => f.message)).toEqual(["export me"]);

  await eraseAccount("mom");
  expect(listDocs("feedback").map((d) => d.data.message)).toEqual(["not mom's"]);
  expect(savedFiles.has(`feedback/mom/${res.body.id}.jpg`)).toBe(false);
});
