/**
 * `npm run synth:sim` — every journey (J0–J9) and `synth provision` / `deprovision`
 * against the REAL backend (functions/src/app.ts with the WP1 synthetic guard) running
 * in-process on the in-memory Firestore, with the scheduled jobs on a simulated clock
 * (helpers/sim.ts). No emulator, no network, nothing reaches production.
 *
 * Order matters (one world): provision → idempotent re-run → negative checks →
 * every journey → J7 refusal → guard invariants → deprovision.
 *
 * Known failing (reported, not hidden): J2 "offline_replay_kept_newer" (finding F1:
 * a late, older location report overwrites the newer position). Printed at the end.
 */
process.env.TZ = "UTC"; // Cloud Functions run in UTC

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ApiClient } from "../src/api";
import type { JourneyResult, StepLine } from "../src/assert";
import { main } from "../src/cli";
import { resolveEnv, RunnerEnv } from "../src/env";
import { FleetError, loadFleet, parseFleet } from "../src/fleet";
import { JOURNEYS } from "../src/journeys";
import { KNOWN_F1 } from "../src/journeys/j2-location";
import type { Journey, JourneyContext } from "../src/journeys/types";
import { JourneyOptions, resolveOptions } from "../src/options";
import { BotPool } from "../src/pool";
import { applyDeprovision, applyProvision, Outcome, planProvision } from "../src/provision";
import { Backend, FakeIdentityToolkit, fake, startBackend, startIdentityToolkit } from "./helpers/backend";
import { FetchSandbox, SimClock, sandboxFetch } from "./helpers/sim";
import { defaultTargets, ProbeTarget } from "../src/journeys/j8-reachability";

jest.setTimeout(600_000);

/** Monday 00:01 UTC = 08:01 in Shanghai: the weekly slot (crew overdue, auto request) */
const START = Date.parse("2026-12-07T00:01:00Z");

let backend: Backend;
let idt: FakeIdentityToolkit;
let sim: SimClock;
let net: FetchSandbox;
let env: RunnerEnv;
let api: ApiClient;
let pool: BotPool;
let tmp: string;
const fleet = loadFleet("emulator");
const results: Array<{ name: string; result: JourneyResult; lines: StepLine[] }> = [];

function envFor(extra: Record<string, string> = {}): RunnerEnv {
  return resolveEnv({ target: "emulator" }, {
    SYNTH_API_BASE: backend.apiBase,
    SYNTH_SIGNER: "keyfile",
    SYNTH_SA_KEY_FILE: idt.keyFile,
    SYNTH_IDENTITY_TOOLKIT_BASE: idt.base,
    SYNTH_FIREBASE_API_KEY: idt.apiKey,
    // J8's relay leg goes through the same in-process API (loopback is allowed in tests)
    SYNTH_RELAY_BASE: backend.apiBase,
    SYNTH_SOS_DRILL: "on",
    ...extra,
  });
}
const authDeps = () => ({ apiKey: idt.apiKey });

beforeAll(async () => {
  backend = await startBackend();
  idt = await startIdentityToolkit();
  fake.resetFakeAdmin();
  fake.sentMessages.length = 0;
  sim = new SimClock(START);
  sim.install();
  net = sandboxFetch();
  env = envFor();
  api = new ApiClient({ baseUrl: env.apiBase, timeoutMs: env.timeoutMs });
  pool = new BotPool(env, api, authDeps(), sim);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "synth-sim-"));
});

afterAll(async () => {
  net?.restore();
  sim?.uninstall();
  await backend?.close();
  await idt?.close();
  if (results.length) {
    const rows = results.map(({ name, result: r }) =>
      `  ${name.padEnd(28)} ${r.ok ? "PASS" : "FAIL"}  steps ${String(r.steps).padStart(3)}` +
      (r.failed_steps.length ? `  failed: ${r.failed_steps.join(", ")}` : "") +
      (r.known_failing.length ? `  KNOWN FAILING: ${r.known_failing.join(", ")}` : "") +
      (r.advisories.length ? `  warn: ${r.advisories.join(", ")}` : ""));
    // eslint-disable-next-line no-console
    console.log(`synth:sim journeys (simulated ${Math.round(sim.slept / 60_000)} min)\n${rows.join("\n")}`);
  }
});

function count(outcomes: Outcome[]) {
  const m: Record<string, Record<string, number>> = {};
  for (const o of outcomes) {
    m[o.step] ??= {};
    m[o.step][o.action] = (m[o.step][o.action] ?? 0) + 1;
  }
  return m;
}

describe("synth provision (WP9)", () => {
  it("dry run prints the exact plan and sends nothing", async () => {
    let out = "";
    const before = idt.calls.length;
    const code = await main(["provision", "--target", "emulator"], {
      out: (s) => (out += s), err: () => undefined,
      env: { SYNTH_API_BASE: backend.apiBase, SYNTH_SIGNER: "keyfile", SYNTH_SA_KEY_FILE: idt.keyFile, SYNTH_IDENTITY_TOOLKIT_BASE: idt.base },
    });
    expect(code).toBe(0);
    expect(out).toMatch(/DRY RUN — nothing is sent \(add --apply to do it\)/);
    expect(out).toMatch(/fleet 13 bots/);
    for (const b of fleet.bots) expect(out).toContain(b.uid);
    expect(out).toMatch(/"displayName":"Bot sh-person-1"/);
    expect(out).toMatch(/synthbot-sh-guardian-1 looks after synthbot-sh-person-1/);
    expect(out).toMatch(/crew "SYNTH Jing'an" \(owner\)/);
    expect(out).not.toMatch(/phone"\s*:/);
    expect(idt.calls.length).toBe(before); // no sign-in: that would create Auth records
    expect(fake.listDocs("users")).toEqual([]);
  });

  it("refuses any uid that is not synthbot-*", () => {
    expect(() => parseFleet({ bots: [{ uid: "sarah-real-user", role: "guardian", city: "Toronto", tz: "America/Toronto", language: "en" }] }))
      .toThrow(FleetError);
    expect(() => parseFleet({ bots: [{ uid: "synthbot-x-1", role: "guardian", city: "Toronto", tz: "America/Toronto", language: "en", phone: "+15550000000" }] }))
      .toThrow(/never have a phone/);
    expect(() => parseFleet({ bots: [{ uid: "synthbot-g-1", role: "guardian", city: "Toronto", tz: "America/Toronto", language: "en", guardianOf: ["real-person"] }] }))
      .toThrow(FleetError);
    const evil = { bots: [{ uid: "real-user", role: "guardian" as const, city: "X", tz: "UTC", language: "en" }] };
    expect(() => planProvision(evil, env)).toThrow(/only synthbot-\* accounts/);
    expect(() => pool.get("real-user")).toThrow(/only synthbot-\* accounts/);
  });

  it("--apply creates the fleet through the public API (bots only, no phone)", async () => {
    const r = await applyProvision(fleet, { env, api, authDeps: authDeps(), clock: sim });
    if (!r.ok) console.log(r.outcomes.filter((o) => o.action === "failed" || o.action === "refused"));
    expect(r.ok).toBe(true);
    expect(count(r.outcomes)).toEqual({
      reachable: { verified: 1 },
      account: { created: 13 },
      guard: { verified: 1 },
      profile: { created: 13 },
      link: { created: 4 },
      auto_trips: { updated: 1 },
      crew: { created: 3 },
      verify: { verified: 13 },
    });
    const users = fake.listDocs("users") as Array<{ id: string; data: Record<string, any> }>;
    expect(users.map((u) => u.id).sort()).toEqual(fleet.bots.map((b) => b.uid).sort());
    for (const u of users) {
      const spec = fleet.bots.find((b) => b.uid === u.id)!;
      expect(u.data).toMatchObject({ synthetic: true, phone: "", role: spec.role, cityName: spec.city, timeZone: spec.tz });
      expect(u.data.displayName).toMatch(/^Bot /);
    }
    const links = fake.listDocs("guardian_links") as Array<{ data: Record<string, any> }>;
    expect(links.map((l) => `${l.data.guardianId}>${l.data.protectedPersonId}`).sort()).toEqual([
      "synthbot-hk-guardian-1>synthbot-hk-person-1",
      "synthbot-sh-driver-guardian-1>synthbot-sh-driver-1",
      "synthbot-sh-guardian-1>synthbot-sh-person-1",
      "synthbot-to-guardian-1>synthbot-to-person-1",
    ]);
    const crews = fake.listDocs("crews") as Array<{ data: Record<string, any> }>;
    expect(crews).toHaveLength(1);
    expect([...crews[0].data.memberIds].sort()).toEqual(["synthbot-sh-rider-1", "synthbot-sh-rider-2", "synthbot-sh-rider-3"]);
    expect(fake.readDoc("users/synthbot-sh-driver-1").autoTrips).toMatchObject({ enabled: true, shareWithGuardians: true, recordPlaces: false });
  });

  it("re-running changes nothing (idempotent)", async () => {
    const before = JSON.stringify([fake.listDocs("users").length, fake.listDocs("guardian_links"), fake.listDocs("crews")]);
    const r = await applyProvision(fleet, { env, api, authDeps: authDeps(), clock: sim });
    expect(r.ok).toBe(true);
    const actions = new Set(r.outcomes.map((o) => o.action));
    expect([...actions].sort()).toEqual(["skipped", "verified"]);
    const after = JSON.stringify([fake.listDocs("users").length, fake.listDocs("guardian_links"), fake.listDocs("crews")]);
    expect(after).toBe(before);
  });

  it("a second guardian for the same person hits the free plan (why pa-guardian-1 stays unlinked)", async () => {
    const pa = await pool.get("synthbot-pa-guardian-1");
    const person = await pool.get("synthbot-sh-person-1");
    const inv = await pa.client.inviteCreate("guardian");
    expect(inv.status).toBe(201);
    const acc = await person.client.inviteAccept({ inviteId: inv.body.inviteId });
    expect(acc.status).toBe(403);
    expect((acc.body as any).code).toBe("PLAN_LIMIT");
    const protectedOfPa = await pa.client.protectedPersons();
    expect(protectedOfPa.body).toEqual([]);
  });
});

/** Every cadence turned on: the whole of each journey runs once. */
function simOptions(over: Partial<JourneyOptions> = {}): JourneyOptions {
  return resolveOptions({}, {
    liveMinutes: 6,
    locationExtras: "all",
    timerMode: "both",
    autoPrivacyFlip: "on",
    autoRequest: "on",
    crewOverdue: "on",
    sosQuietMs: 180_000,
    sosResolver: "person",
    keepTrips: 3,
    resultsFile: path.join(tmp, "results.jsonl"),
    summaryDir: path.join(tmp, "summary"),
    ...over,
  });
}

/** J8 in the sim: the API and the relay (both loopback) + one advisory target that is down */
function simProbeTargets(): ProbeTarget[] {
  const mine = defaultTargets({ apiBase: backend.apiBase, relayBase: backend.apiBase, via: ["direct", "relay"] })
    .filter((t) => t.group === "api" || t.group === "relay");
  return [...mine, { id: "control-closed", label: "Control: closed port (advisory)", url: "http://127.0.0.1:9/", kind: "http", group: "control" }];
}

async function runJourney(j: Journey, name = j.name, over: Partial<JourneyContext> = {}) {
  const lines: StepLine[] = [];
  const opts = (over.options as JourneyOptions | undefined) ?? simOptions();
  const result = await j.run({
    env, api, authDeps: authDeps(), clock: sim, pool, fleet, options: opts,
    probe: { targets: simProbeTargets(), samples: 1, timeoutMs: 2000 },
    emit: (l) => {
      if ("step" in l) lines.push(l);
      if (opts.resultsFile) fs.appendFileSync(opts.resultsFile, JSON.stringify(l) + "\n");
    },
    ...over,
  });
  results.push({ name, result, lines });
  return { result, lines };
}

function explain(lines: StepLine[]) {
  return lines.filter((l) => !l.ok && !l.known_failing).map((l) => ({ step: l.step, error: l.error, checks: l.checks?.filter((c) => !c.ok) }));
}

describe("every journey against the in-process backend (WP11)", () => {
  const byName = (n: string) => JOURNEYS.find((j) => j.name === n)!;

  it.each(JOURNEYS.filter((j) => j.name !== "cleanup").map((j) => [j.name]))("%s passes", async (name) => {
    const { result, lines } = await runJourney(byName(name));
    if (!result.ok) console.log(name, JSON.stringify(explain(lines), null, 2));
    expect(result.failed_steps).toEqual([]);
    expect(result.ok).toBe(true);
    if (name === "location" || name === "location-toronto") {
      // F1: reported as known failing, never as a pass
      const offline = lines.find((l) => l.step === "offline_replay_kept_newer");
      expect(offline).toBeDefined();
      if (!offline!.ok) expect(offline!.known_failing).toBe(KNOWN_F1);
    }
    for (const l of lines) expect(l).toMatchObject({ synthetic: true, target: "emulator" });
  });

  it("sos passes with the guardian closing it too (falseAlarm)", async () => {
    const { result, lines } = await runJourney(byName("sos"), "sos (guardian)", { options: simOptions({ sosResolver: "guardian" }) });
    if (!result.ok) console.log(JSON.stringify(explain(lines), null, 2));
    expect(result.ok).toBe(true);
    expect(lines.find((l) => l.step === "resolve")?.detail).toMatchObject({ resolution: "falseAlarm" });
  });

  it("J7 refuses without SYNTH_SOS_DRILL=on and signs nobody in", async () => {
    const before = fake.listDocs("sos_events").length;
    const off = envFor({ SYNTH_SOS_DRILL: "" });
    const freshPool = new BotPool(off, api, authDeps(), sim);
    const { result, lines } = await runJourney(byName("sos"), "sos (drill off: must refuse)", { env: off, pool: freshPool });
    expect(result.ok).toBe(false);
    expect(result.failed_steps).toEqual(["guard_drill_enabled"]);
    expect(lines.map((l) => l.step)).toEqual(["guard_drill_enabled"]);
    expect(freshPool.signedIn()).toEqual([]);
    expect(fake.listDocs("sos_events").length).toBe(before);
  });

  it("cleanup leaves nothing open and writes the daily summary", async () => {
    const { result, lines } = await runJourney(byName("cleanup"));
    if (!result.ok) console.log(JSON.stringify(explain(lines), null, 2));
    expect(result.ok).toBe(true);
    const summary = lines.find((l) => l.step === "summary")!;
    expect(fs.existsSync(String(summary.detail?.file))).toBe(true);
    const sum = JSON.parse(fs.readFileSync(String(summary.detail?.file), "utf8"));
    expect(sum.journeys.map((j: { journey: string }) => j.journey)).toEqual(expect.arrayContaining(["canary", "live", "sos", "crew"]));
    // Nothing left open
    expect((fake.listDocs("sos_events") as Array<{ data: any }>).filter((s) => !s.data.resolvedAt)).toEqual([]);
    expect((fake.listDocs("trips") as Array<{ data: any }>).filter((t) => t.data.status === "recording")).toEqual([]);
    expect((fake.listDocs("trips") as Array<{ data: any }>).filter((t) => t.data.source === "auto")).toEqual([]);
  });

  it("the guard held: no APNs push, no network, inboxes filled, scheduler clean", async () => {
    expect(fake.sentMessages).toEqual([]);
    expect(new Set(net.external)).toEqual(new Set(net.external.filter((h) => /usgs|gdacs|weather\.gov|police\.uk|arcgis/.test(h))));
    const g = await pool.get("synthbot-sh-guardian-1");
    const inbox = await g.client.syntheticInbox(undefined, 500);
    expect(inbox.status).toBe(200);
    const actions = new Set(inbox.body.items.map((i) => (i.data as { action?: string } | null)?.action));
    for (const a of ["sos_alert", "checkin_safe", "home_timer_expired"]) expect(actions).toContain(a);
    // Every SOS / SMS / call to a bot went to the sink, none to a provider
    expect(inbox.body.items.every((i) => ["push", "sms", "voice"].includes(i.channel))).toBe(true);
    expect(sim.jobErrors).toEqual([]);
  });
});

describe("synth deprovision", () => {
  it("--apply deletes every bot account and its data; a second run finds nothing", async () => {
    const r = await applyDeprovision(fleet, { env, api, authDeps: authDeps(), clock: sim });
    if (!r.ok) console.log(r.outcomes.filter((o) => o.action !== "deleted"));
    expect(r.ok).toBe(true);
    expect(count(r.outcomes)).toEqual({ delete: { deleted: 13 } });
    expect(fake.listDocs("users")).toEqual([]);
    expect(fake.listDocs("guardian_links")).toEqual([]);
    expect(fake.listDocs("trips")).toEqual([]);
    expect(fake.listDocs("sos_events")).toEqual([]);

    const again = await applyDeprovision(fleet, { env, api, authDeps: authDeps(), clock: sim });
    expect(again.ok).toBe(true);
    expect(count(again.outcomes)).toEqual({ delete: { absent: 13 } });
  });
});
