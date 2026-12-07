import { main, parseArgs } from "../src/cli";

function run(argv: string[], env: NodeJS.ProcessEnv = {}) {
  let out = "";
  let err = "";
  return main(argv, { out: (s) => (out += s), err: (s) => (err += s), env }).then((code) => ({ code, out, err }));
}

describe("synth CLI", () => {
  it("parses flags", () => {
    expect(parseArgs(["run", "canary", "--target", "prod", "--dry-run", "--bot=synthbot-x"])).toEqual({
      cmd: "run", args: ["canary"], flags: { target: "prod", "dry-run": true, bot: "synthbot-x" },
    });
  });

  it("dry run prints the plan and sends nothing (no fetch is wired at all)", async () => {
    const r = await run(["run", "canary", "--target", "prod", "--dry-run"], { SYNTH_SIGNER_SA: "synthetics-runner@sweethome-b4e82.iam.gserviceaccount.com" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/DRY RUN — nothing is sent/);
    expect(r.out).toMatch(/a real prod run also needs SYNTH_ALLOW_PROD=1/);
    expect(r.out).toMatch(/GET https:\/\/us-central1-sweethome-b4e82\.cloudfunctions\.net\/api\/health/);
    expect(r.out).toMatch(/signJwt as synthetics-runner@/);
  });

  it("a real prod run without SYNTH_ALLOW_PROD=1 is refused with exit 2", async () => {
    const r = await run(["run", "canary", "--target", "prod"]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/SYNTH_ALLOW_PROD=1/);
  });

  it("unknown and bad journeys/targets", async () => {
    expect((await run(["run", "nope"])).err).toMatch(/unknown journey or suite "nope"/);
    expect((await run(["run", "canary,nope"])).err).toMatch(/unknown journey or suite "nope"/);
    expect((await run(["run", "canary", "--target", "staging"])).code).toBe(2);
    expect((await run(["run"])).code).toBe(2);
    expect((await run(["frobnicate"])).code).toBe(2);
    expect((await run(["help"])).out).toMatch(/synth run <journey\|suite>/);
  });

  it("dry run of a suite prints every journey's plan", async () => {
    const r = await run(["run", "hourly", "--target", "prod", "--dry-run"]);
    expect(r.code).toBe(0);
    for (const j of ["checkin (J3)", "auto (J4)", "nearby (J5)", "crew (J6)", "live-toronto (J1)", "location-toronto (J2)"]) {
      expect(r.out).toContain(`journey: ${j}`);
    }
    const sos = await run(["run", "sos", "--target", "prod", "--dry-run"]);
    expect(sos.out).toMatch(/SYNTH_SOS_DRILL=on \(now OFF: the drill will refuse\)/);
  });

  it("provision / deprovision: dry run by default, --apply on prod needs SYNTH_ALLOW_PROD=1", async () => {
    const plan = await run(["provision", "--target", "prod"]);
    expect(plan.code).toBe(0);
    expect(plan.out).toMatch(/DRY RUN — nothing is sent \(add --apply to do it\)/);
    expect(plan.out).toMatch(/fleet 13 bots/);
    expect(plan.out).toMatch(/--apply on prod also needs SYNTH_ALLOW_PROD=1/);
    expect(plan.out).toMatch(/GET https:\/\/us-central1-sweethome-b4e82\.cloudfunctions\.net\/api\/health/);
    expect(plan.out).toMatch(/synthbot-hk-guardian-1 looks after synthbot-hk-person-1/);
    const down = await run(["deprovision", "--target", "prod"]);
    expect(down.code).toBe(0);
    expect(down.out).toMatch(/\[delete\] synthbot-hk-guardian-1/);
    const refused = await run(["provision", "--target", "prod", "--apply"]);
    expect(refused.code).toBe(2);
    expect(refused.err).toMatch(/SYNTH_ALLOW_PROD=1/);
    expect((await run(["provision", "--apply", "--dry-run"])).code).toBe(2);
  });

  it("list and traces", async () => {
    const list = (await run(["list"])).out;
    expect(list).toMatch(/canary\s+J0/);
    expect(list).toMatch(/sos\s+J7/);
    expect(list).toMatch(/hourly\s+checkin auto nearby crew live-toronto location-toronto/);
    expect(list).toMatch(/every-5-min\s+canary location/);
    const t = await run(["traces"]);
    expect(t.out).toMatch(/shanghai-walk-jingan-peoples-square\.gpx\n\s+3\.00 km/);
    expect(t.out.match(/\.gpx/g)).toHaveLength(7);
  });

  it("auth-check reports a missing plist without printing anything secret", async () => {
    const r = await run(["auth-check", "--target", "prod"], { SYNTH_GOOGLE_SERVICE_INFO: "/nonexistent/GoogleService-Info.plist", SYNTH_SIGNER: "refresh" });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/API key: MISSING/);
    expect(r.out).toMatch(/refresh dir: not set/);
  });
});
