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

  it("unknown, planned and bad journeys/targets", async () => {
    expect((await run(["run", "nope"])).err).toMatch(/unknown journey/);
    const planned = await run(["run", "sos"]);
    expect(planned.code).toBe(2);
    expect(planned.err).toMatch(/not built yet: J7 SOS drill/);
    expect((await run(["run", "canary", "--target", "staging"])).code).toBe(2);
    expect((await run(["run"])).code).toBe(2);
    expect((await run(["frobnicate"])).code).toBe(2);
    expect((await run(["help"])).out).toMatch(/synth run <journey>/);
  });

  it("list and traces", async () => {
    expect((await run(["list"])).out).toMatch(/canary\s+J0/);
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
