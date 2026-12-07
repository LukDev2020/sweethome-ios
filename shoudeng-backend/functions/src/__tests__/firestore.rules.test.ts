/**
 * Firestore security rules. Clients never touch Firestore directly (the app and the
 * web pages go through the API, Admin SDK), so the deployed rules refuse every
 * direct read and write — a signed-in user's ID token must not open anything over
 * the REST API that the API filters.
 *
 * The text checks always run. The emulator suite evaluates the real rules engine:
 *   npm run test:rules
 *   (= firebase emulators:exec --only firestore "jest firestore.rules")
 * Without FIRESTORE_EMULATOR_HOST it is skipped and says so.
 */
import * as fs from "fs";
import * as path from "path";
import {
  initializeTestEnvironment,
  assertFails,
  RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  doc, getDoc, setDoc, updateDoc, getDocs, collection, deleteDoc, query, where,
} from "firebase/firestore";

const root = path.resolve(__dirname, "../../..");
const RULES = fs.readFileSync(path.join(root, "firestore.rules"), "utf8");
const emulator = process.env.FIRESTORE_EMULATOR_HOST;
const d = emulator ? describe : describe.skip;

describe("firestore.rules (text)", () => {
  const code = RULES.replace(/\/\/.*$/gm, "");

  it("is deployed by firebase.json", () => {
    const config = JSON.parse(fs.readFileSync(path.join(root, "firebase.json"), "utf8"));
    expect(config.firestore?.rules).toBe("firestore.rules");
  });

  it("refuses every direct read and write", () => {
    expect(code).toMatch(/match \/\{document=\*\*\}/);
    expect(code).toMatch(/allow read, write: if false;/);
    // No rule anywhere grants access
    expect(code).not.toMatch(/allow[^;]*if\s+(?!false\s*;)/);
    expect((code.match(/allow /g) ?? []).length).toBe(1);
  });
});

if (!emulator) {
  // eslint-disable-next-line no-console
  console.warn("[rules] FIRESTORE_EMULATOR_HOST not set — run `npm run test:rules` to evaluate firestore.rules");
}

let env: RulesTestEnvironment;

d("firestore.rules (emulator)", () => {
  beforeAll(async () => {
    const [host, port] = emulator!.split(":");
    env = await initializeTestEnvironment({
      projectId: "demo-shoudeng-rules",
      firestore: { rules: RULES, host, port: Number(port) },
    });
  });
  afterAll(async () => env?.cleanup());

  beforeEach(async () => {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "users/mom"), { displayName: "Mom", role: "protected", phone: "+861", locale: "zh" });
      await setDoc(doc(db, "guardian_links/sarah_mom"), {
        guardianId: "sarah", protectedPersonId: "mom", status: "active",
        permissions: { canSeeLocation: true, canSeeBattery: true },
      });
      await setDoc(doc(db, "medical_cards/mom"), { userId: "mom", bloodType: "O+" });
      await setDoc(doc(db, "medical_card_shares/tok-valid"), { userId: "mom" });
      await setDoc(doc(db, "family_posts/p1"), { authorId: "mom", text: "hi" });
      await setDoc(doc(db, "family_posts/p1/comments/c1"), { authorId: "sarah", text: "hello" });
      await setDoc(doc(db, "sos_events/s1"), { protectedPersonId: "mom", duressCancelled: true, batteryLevel: 0.4 });
      await setDoc(doc(db, "user_telemetry/mom"), { batteryLevel: 0.4 });
      await setDoc(doc(db, "trips/t1"), { userId: "mom" });
    });
  });

  const as = (uid: string) => env.authenticatedContext(uid).firestore();
  const anon = () => env.unauthenticatedContext().firestore();

  it("the owner cannot read or edit their own docs directly (the API does it)", async () => {
    await assertFails(getDoc(doc(as("mom"), "users/mom")));
    await assertFails(updateDoc(doc(as("mom"), "users/mom"), { displayName: "M" }));
    await assertFails(getDoc(doc(as("mom"), "medical_cards/mom")));
    await assertFails(getDoc(doc(as("mom"), "sos_events/s1")));
    await assertFails(getDoc(doc(as("mom"), "trips/t1")));
  });

  it("an active guardian cannot read the person's data or change the link", async () => {
    await assertFails(getDoc(doc(as("sarah"), "sos_events/s1")));
    await assertFails(getDoc(doc(as("sarah"), "user_telemetry/mom")));
    await assertFails(getDoc(doc(as("sarah"), "guardian_links/sarah_mom")));
    await assertFails(updateDoc(doc(as("sarah"), "guardian_links/sarah_mom"), { status: "revoked" }));
    await assertFails(updateDoc(doc(as("mom"), "guardian_links/sarah_mom"), { status: "revoked" }));
    await assertFails(getDocs(query(collection(as("sarah"), "trips"), where("userId", "==", "mom"))));
  });

  it("family posts and comments are not readable or writable directly", async () => {
    await assertFails(getDoc(doc(as("mom"), "family_posts/p1")));
    await assertFails(getDocs(collection(as("sarah"), "family_posts/p1/comments")));
    await assertFails(setDoc(doc(as("mom"), "family_posts/p2"), { authorId: "mom", text: "x" }));
  });

  it("nobody, signed in or not, reads, writes or deletes anything", async () => {
    await assertFails(getDoc(doc(anon(), "medical_card_shares/tok-valid")));
    await assertFails(getDoc(doc(as("mallory"), "medical_card_shares/tok-valid")));
    await assertFails(setDoc(doc(as("mallory"), "device_tokens/x"), { userId: "mallory", token: "t" }));
    await assertFails(deleteDoc(doc(as("mom"), "sos_events/s1")));
    await assertFails(getDoc(doc(as("mallory"), "anything/at-all")));
  });
});
