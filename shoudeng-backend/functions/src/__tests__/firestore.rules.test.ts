/**
 * Firestore security rules, evaluated by the real rules engine (Firestore
 * emulator + @firebase/rules-unit-testing). The old version of this file
 * regex-matched the rules text and would have passed with the logic inverted.
 *
 * Run:  npm run test:rules
 *   (= firebase emulators:exec --only firestore "jest firestore.rules")
 * Without FIRESTORE_EMULATOR_HOST the suite is skipped and says so.
 */
import * as fs from "fs";
import * as path from "path";
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  doc, getDoc, setDoc, updateDoc, getDocs, collection, deleteDoc, Timestamp, query, where,
} from "firebase/firestore";

const RULES = fs.readFileSync(path.resolve(__dirname, "../../../firestore.rules"), "utf8");
const emulator = process.env.FIRESTORE_EMULATOR_HOST;
const d = emulator ? describe : describe.skip;

if (!emulator) {
  // eslint-disable-next-line no-console
  console.warn("[rules] FIRESTORE_EMULATOR_HOST not set — run `npm run test:rules` to evaluate firestore.rules");
}

let env: RulesTestEnvironment;

const future = () => Timestamp.fromMillis(Date.now() + 3600_000);
const past = () => Timestamp.fromMillis(Date.now() - 3600_000);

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
      await setDoc(doc(db, "users/sarah"), { displayName: "Sarah", role: "guardian", phone: "+141" });
      await setDoc(doc(db, "guardian_links/sarah_mom"), {
        guardianId: "sarah", protectedPersonId: "mom", status: "active",
        permissions: { canSeeLocation: true, canSeeBattery: true },
      });
      await setDoc(doc(db, "guardian_links/kevin_mom"), {
        guardianId: "kevin", protectedPersonId: "mom", status: "revoked",
        permissions: { canSeeLocation: false },
      });
      // Health is opt-in per guardian: Hana may see Mom's medical card, Sarah may not
      await setDoc(doc(db, "guardian_links/hana_mom"), {
        guardianId: "hana", protectedPersonId: "mom", status: "active",
        permissions: { canSeeLocation: true, canSeeHealth: true },
      });
      await setDoc(doc(db, "guardian_links/ivan_mom"), {
        guardianId: "ivan", protectedPersonId: "mom", status: "revoked",
        permissions: { canSeeHealth: true },
      });
      await setDoc(doc(db, "medical_cards/mom"), { userId: "mom", bloodType: "O+" });
      await setDoc(doc(db, "medical_card_shares/tok-valid"), { userId: "mom", expiresAt: future() });
      await setDoc(doc(db, "medical_card_shares/tok-expired"), { userId: "mom", expiresAt: past() });
      await setDoc(doc(db, "family_posts/p1"), { authorId: "mom", text: "hi" });
      await setDoc(doc(db, "device_tokens/mallory_ios"), { userId: "mallory", token: "t" });
    });
  });

  const as = (uid: string) => env.authenticatedContext(uid).firestore();
  const anon = () => env.unauthenticatedContext().firestore();

  describe("medical_cards (health permission)", () => {
    it("the owner reads their own card", async () => {
      await assertSucceeds(getDoc(doc(as("mom"), "medical_cards/mom")));
    });
    it("a guardian the person lets see their health reads it", async () => {
      await assertSucceeds(getDoc(doc(as("hana"), "medical_cards/mom")));
    });
    it("an active guardian without the health permission cannot", async () => {
      await assertFails(getDoc(doc(as("sarah"), "medical_cards/mom")));
    });
    it("a revoked guardian (even one that had it) and strangers cannot", async () => {
      await assertFails(getDoc(doc(as("ivan"), "medical_cards/mom")));
      await assertFails(getDoc(doc(as("mallory"), "medical_cards/mom")));
      await assertFails(getDoc(doc(anon(), "medical_cards/mom")));
    });
  });

  describe("medical_card_shares", () => {
    it("anyone with the token can get a valid share", async () => {
      await assertSucceeds(getDoc(doc(anon(), "medical_card_shares/tok-valid")));
    });
    it("an expired share cannot be read", async () => {
      await assertFails(getDoc(doc(anon(), "medical_card_shares/tok-expired")));
    });
    it("shares cannot be listed (that would leak every token)", async () => {
      await assertFails(getDocs(collection(anon(), "medical_card_shares")));
      await assertFails(getDocs(collection(as("sarah"), "medical_card_shares")));
    });
    it("shares are created through the API only (a client could pick a guessable token)", async () => {
      await assertFails(setDoc(doc(as("sarah"), "medical_card_shares/x"), { userId: "mom", expiresAt: future() }));
      await assertFails(setDoc(doc(as("mom"), "medical_card_shares/y"), { userId: "mom", expiresAt: future() }));
      await assertFails(deleteDoc(doc(as("mom"), "medical_card_shares/tok-valid")));
    });
  });

  describe("guardian_links transitions", () => {
    it("a revoked guardian cannot re-activate their link", async () => {
      await assertFails(updateDoc(doc(as("kevin"), "guardian_links/kevin_mom"), { status: "active" }));
    });
    it("a guardian cannot grant themselves permissions", async () => {
      await assertFails(updateDoc(doc(as("sarah"), "guardian_links/sarah_mom"), { "permissions.canSeeLocation": true, status: "active" }));
      await assertFails(updateDoc(doc(as("kevin"), "guardian_links/kevin_mom"), { "permissions.canSeeLocation": true }));
    });
    it("a guardian may step down", async () => {
      await assertSucceeds(updateDoc(doc(as("sarah"), "guardian_links/sarah_mom"), { status: "revoked" }));
    });
    it("the protected person may change permissions or revoke, not re-activate", async () => {
      await assertSucceeds(updateDoc(doc(as("mom"), "guardian_links/sarah_mom"), { "permissions.canSeeBattery": false }));
      await assertSucceeds(updateDoc(doc(as("mom"), "guardian_links/sarah_mom"), { status: "revoked" }));
      await assertFails(updateDoc(doc(as("mom"), "guardian_links/kevin_mom"), { status: "active" }));
    });
    it("nobody can re-point a link at someone else", async () => {
      await assertFails(updateDoc(doc(as("mom"), "guardian_links/sarah_mom"), { guardianId: "mallory" }));
      await assertFails(updateDoc(doc(as("sarah"), "guardian_links/sarah_mom"), { protectedPersonId: "dad", status: "revoked" }));
    });
    it("clients cannot create links", async () => {
      await assertFails(setDoc(doc(as("mallory"), "guardian_links/mallory_mom"), { guardianId: "mallory", protectedPersonId: "mom", status: "active" }));
    });
    it("nobody deletes a link directly (removal goes through the API)", async () => {
      await assertFails(deleteDoc(doc(as("sarah"), "guardian_links/sarah_mom")));
      await assertFails(deleteDoc(doc(as("mom"), "guardian_links/sarah_mom")));
      await assertFails(deleteDoc(doc(as("kevin"), "guardian_links/kevin_mom")));
    });
    it("strangers cannot read links", async () => {
      await assertFails(getDoc(doc(as("mallory"), "guardian_links/sarah_mom")));
      await assertSucceeds(getDoc(doc(as("sarah"), "guardian_links/sarah_mom")));
    });
  });

  describe("users", () => {
    it("own profile fields are editable", async () => {
      await assertSucceeds(updateDoc(doc(as("mom"), "users/mom"), { displayName: "Mama", locale: "en" }));
    });
    it("phone and role are server-managed", async () => {
      await assertFails(updateDoc(doc(as("mom"), "users/mom"), { phone: "+10000000000" }));
      await assertFails(updateDoc(doc(as("mom"), "users/mom"), { role: "guardian" }));
    });
    it("nobody edits someone else's profile, and accounts are created by the server", async () => {
      await assertFails(updateDoc(doc(as("sarah"), "users/mom"), { displayName: "x" }));
      await assertFails(setDoc(doc(as("new"), "users/new"), { displayName: "N", role: "guardian", phone: "+1" }));
    });
  });

  describe("client writes are closed (the apps write through the API)", () => {
    it("a device token cannot be moved onto someone else's account", async () => {
      await assertFails(updateDoc(doc(as("mallory"), "device_tokens/mallory_ios"), { userId: "mom" }));
      await assertFails(setDoc(doc(as("mallory"), "device_tokens/new"), { userId: "mallory", token: "t" }));
    });
    it("posts and comments cannot be written by clients, even by family", async () => {
      await assertFails(setDoc(doc(as("sarah"), "family_posts/p1/comments/c1"), { authorId: "sarah", text: "❤️" }));
      await assertFails(setDoc(doc(as("mallory"), "family_posts/p2"), { authorId: "mallory", text: "x" }));
      await assertFails(updateDoc(doc(as("mom"), "family_posts/p1"), { authorId: "mom", text: "I'm safe" }));
    });
    it("safe zones, medical cards and crash reports are server-written", async () => {
      await assertFails(setDoc(doc(as("mom"), "safe_zones/z1"), { userId: "mom", radius: 100 }));
      await assertFails(setDoc(doc(as("mom"), "medical_cards/mom"), { bloodType: "A+" }));
      await assertFails(setDoc(doc(as("mom"), "crash_reports/r1"), { userId: "mom" }));
    });
    it("family can still read a post", async () => {
      await assertSucceeds(getDoc(doc(as("sarah"), "family_posts/p1")));
      await assertFails(getDoc(doc(as("mallory"), "family_posts/p1")));
    });
  });

  describe("server-only collections", () => {
    it("SOS events and timeline cannot be written by clients", async () => {
      await assertFails(setDoc(doc(as("mom"), "sos_events/s1"), { protectedPersonId: "mom" }));
      await assertFails(setDoc(doc(as("mom"), "timeline_entries/t1"), { userId: "mom" }));
    });
    it("guardians can read the person's SOS, strangers cannot", async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), "sos_events/s1"), { protectedPersonId: "mom", resolvedAt: null });
      });
      await assertSucceeds(getDoc(doc(as("sarah"), "sos_events/s1")));
      await assertFails(getDoc(doc(as("kevin"), "sos_events/s1"))); // revoked
      await assertFails(getDoc(doc(as("mallory"), "sos_events/s1")));
    });
    it("a guardian the location is hidden from cannot read the SOS doc (position, last drop-off)", async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await setDoc(doc(db, "guardian_links/lily_mom"), {
          guardianId: "lily", protectedPersonId: "mom", status: "active",
          permissions: { canSeeLocation: false },
        });
        await setDoc(doc(db, "sos_events/s2"), {
          protectedPersonId: "mom", resolvedAt: null, latitude: 31.2, longitude: 121.4,
          lastVehicleExit: { latitude: 31.2, longitude: 121.4, placeName: "Jing'an" },
        });
      });
      await assertFails(getDoc(doc(as("lily"), "sos_events/s2")));
      await assertFails(getDocs(query(collection(as("lily"), "sos_events"), where("protectedPersonId", "==", "mom"))));
      await assertSucceeds(getDoc(doc(as("sarah"), "sos_events/s2")));
      await assertSucceeds(getDoc(doc(as("mom"), "sos_events/s2")));
    });
    it("integrity proofs are served by the API only", async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), "integrity_proofs/2026-12-01"), { date: "2026-12-01", merkleRoot: "ab", recordCount: 42 });
      });
      await assertFails(getDoc(doc(as("mallory"), "integrity_proofs/2026-12-01")));
      await assertFails(getDocs(collection(as("mallory"), "integrity_proofs")));
      await assertFails(getDoc(doc(as("mom"), "integrity_proofs/2026-12-01")));
    });
    it("unknown collections are denied", async () => {
      await assertFails(getDoc(doc(as("mom"), "anything/else")));
      await assertFails(deleteDoc(doc(as("mom"), "voice_calls/CA1")));
    });
  });

  describe("trips follow the per-guardian location setting", () => {
    beforeEach(async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await setDoc(doc(db, "guardian_links/lily_mom"), {
          guardianId: "lily", protectedPersonId: "mom", status: "active",
          permissions: { canSeeLocation: false, canSeeBattery: true },
        });
        await setDoc(doc(db, "guardian_links/tom_mom"), { guardianId: "tom", protectedPersonId: "mom", status: "active" });
        await setDoc(doc(db, "trips/t1"), { userId: "mom", status: "completed" });
        await setDoc(doc(db, "trips/t1/points/p1"), { latitude: 43.7, longitude: -79.4 });
      });
    });
    it("the person and a guardian who may see location can read trips and points", async () => {
      for (const uid of ["mom", "sarah", "tom"]) {
        await assertSucceeds(getDoc(doc(as(uid), "trips/t1")));
        await assertSucceeds(getDoc(doc(as(uid), "trips/t1/points/p1")));
      }
    });
    it("a guardian the location is hidden from, a revoked guardian and a stranger cannot", async () => {
      for (const uid of ["lily", "kevin", "mallory"]) {
        await assertFails(getDoc(doc(as(uid), "trips/t1")));
        await assertFails(getDoc(doc(as(uid), "trips/t1/points/p1")));
      }
    });
    it("automatic rides: only the person reads them directly (guardians go through the API)", async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await setDoc(doc(db, "users/mom"), { displayName: "Mom", autoTrips: { enabled: true, shareWithGuardians: true } });
        await setDoc(doc(db, "trips/auto_r1"), { userId: "mom", status: "completed", source: "auto", exit: { latitude: 43.7, longitude: -79.4 } });
        await setDoc(doc(db, "trips/auto_r1/points/p1"), { latitude: 43.7, longitude: -79.4 });
        await setDoc(doc(db, "trips/m1"), { userId: "mom", status: "completed", source: "manual" });
      });
      await assertSucceeds(getDoc(doc(as("mom"), "trips/auto_r1")));
      await assertSucceeds(getDoc(doc(as("mom"), "trips/auto_r1/points/p1")));
      for (const uid of ["sarah", "tom", "lily", "kevin", "mallory"]) {
        await assertFails(getDoc(doc(as(uid), "trips/auto_r1")));
        await assertFails(getDoc(doc(as(uid), "trips/auto_r1/points/p1")));
      }
      // An explicit "manual" source reads like a trip without the field
      await assertSucceeds(getDoc(doc(as("sarah"), "trips/m1")));
      await assertFails(getDoc(doc(as("lily"), "trips/m1")));
    });
    it("guardians cannot list trips (a list would include automatic rides and drop-off places)", async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), "trips/auto_r2"), { userId: "mom", status: "completed", source: "auto", exit: { latitude: 43.7, longitude: -79.4 } });
      });
      const byMom = (uid: string) => query(collection(as(uid), "trips"), where("userId", "==", "mom"));
      for (const uid of ["sarah", "tom", "lily", "kevin", "mallory"]) {
        await assertFails(getDocs(byMom(uid)));
      }
      await assertFails(getDocs(query(collection(as("sarah"), "trips"), where("userId", "==", "mom"), where("source", "==", "manual"))));
      const own = await assertSucceeds(getDocs(byMom("mom")));
      expect(own.docs.map((d) => d.id).sort()).toEqual(["auto_r2", "t1"]);
      // Single trips still work for a guardian who may see the location
      await assertSucceeds(getDoc(doc(as("sarah"), "trips/t1")));
      await assertFails(getDoc(doc(as("sarah"), "trips/auto_r2")));
    });
  });

  describe("automatic trips: places stayed and requests", () => {
    beforeEach(async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await setDoc(doc(db, "place_visits/mom_v1"), { userId: "mom", latitude: 43.7, longitude: -79.4, hidden: false });
        await setDoc(doc(db, "auto_trip_requests/sarah_mom"), { guardianId: "sarah", personId: "mom", status: "pending" });
      });
    });
    it("only the person reads their places; nobody writes them", async () => {
      await assertSucceeds(getDoc(doc(as("mom"), "place_visits/mom_v1")));
      for (const uid of ["sarah", "kevin", "mallory"]) {
        await assertFails(getDoc(doc(as(uid), "place_visits/mom_v1")));
      }
      await assertFails(setDoc(doc(as("mom"), "place_visits/mom_v2"), { userId: "mom", latitude: 1, longitude: 2 }));
      await assertFails(updateDoc(doc(as("mom"), "place_visits/mom_v1"), { hidden: true }));
      await assertFails(deleteDoc(doc(as("mom"), "place_visits/mom_v1")));
    });
    it("a request is read by the guardian who asked and the person asked, written by nobody", async () => {
      await assertSucceeds(getDoc(doc(as("mom"), "auto_trip_requests/sarah_mom")));
      await assertSucceeds(getDoc(doc(as("sarah"), "auto_trip_requests/sarah_mom")));
      await assertFails(getDoc(doc(as("mallory"), "auto_trip_requests/sarah_mom")));
      await assertFails(setDoc(doc(as("sarah"), "auto_trip_requests/sarah_mom"), { guardianId: "sarah", personId: "mom" }));
      await assertFails(setDoc(doc(as("tom"), "auto_trip_requests/tom_mom"), { guardianId: "tom", personId: "mom" }));
    });
  });

  describe("invites", () => {
    it("a pending invite cannot be rewritten by someone else", async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), "invites/i1"), { createdBy: "mom", status: "pending", code: "123456" });
      });
      await assertFails(updateDoc(doc(as("mallory"), "invites/i1"), { status: "accepted" }));
      await assertFails(getDocs(query(collection(as("mallory"), "invites"), where("code", "==", "123456"))));
    });

    it("clients cannot create or change invites at all (a planted invite could capture a code)", async () => {
      await assertFails(setDoc(doc(as("mallory"), "invites/planted"), {
        createdBy: "mallory", status: "pending", code: "123456", createdAt: Timestamp.now(),
      }));
      await env.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), "invites/i2"), { createdBy: "mom", status: "pending", code: "654321" });
      });
      await assertFails(updateDoc(doc(as("mom"), "invites/i2"), { status: "cancelled" }));
      await assertSucceeds(getDoc(doc(as("mom"), "invites/i2")));
    });
  });

  describe("emergency contacts and organizations", () => {
    it("emergency contacts are read by the owner and written only through the API", async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), "emergency_contacts/mom"), { contacts: [] });
      });
      await assertSucceeds(getDoc(doc(as("mom"), "emergency_contacts/mom")));
      await assertFails(setDoc(doc(as("mom"), "emergency_contacts/mom"), {
        contacts: Array.from({ length: 50 }, (_, i) => ({ id: `c${i}`, phone: `+1900555${String(i).padStart(4, "0")}` })),
      }));
      await assertFails(getDoc(doc(as("mallory"), "emergency_contacts/mom")));
    });

    it("organizations are not readable by every signed-in user", async () => {
      await env.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), "organizations/o1"), { name: "Fleet", adminIds: ["boss"], partnerCode: "P1" });
      });
      await assertFails(getDoc(doc(as("mallory"), "organizations/o1")));
      await assertFails(getDocs(collection(as("mallory"), "organizations")));
    });
  });
});
