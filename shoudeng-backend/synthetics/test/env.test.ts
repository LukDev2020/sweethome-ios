import { resolveEnv, ConfigError, PROD_API_BASE, isLoopbackUrl } from "../src/env";

describe("targets and guards", () => {
  it("prod needs --target prod AND SYNTH_ALLOW_PROD=1", () => {
    expect(() => resolveEnv({ target: "prod" }, {})).toThrow(ConfigError);
    expect(() => resolveEnv({ target: "prod" }, { SYNTH_ALLOW_PROD: "yes" })).toThrow(/SYNTH_ALLOW_PROD=1/);
    const env = resolveEnv({ target: "prod" }, { SYNTH_ALLOW_PROD: "1" });
    expect(env.apiBase).toBe(PROD_API_BASE);
    expect(env.projectId).toBe("sweethome-b4e82");
    expect(env.identityToolkitBase).toBe("https://identitytoolkit.googleapis.com/v1");
    expect(env.iosBundleId).toBe("com.shoudeng.app");
  });

  it("a prod dry run only needs the flag (it sends nothing)", () => {
    const env = resolveEnv({ target: "prod", dryRun: true }, {});
    expect(env.dryRun).toBe(true);
    expect(env.prodAllowed).toBe(false);
  });

  it("the default target is the emulator, loopback only", () => {
    const env = resolveEnv({ target: "emulator" }, {});
    expect(env.apiBase).toBe("http://127.0.0.1:5001/demo-shoudeng/us-central1/api");
    expect(() => resolveEnv({ target: "emulator" }, { SYNTH_API_BASE: PROD_API_BASE })).toThrow(/loopback/);
    expect(() => resolveEnv({ target: "emulator" }, { SYNTH_API_BASE: "http://10.0.0.5:5001/x" })).toThrow(/loopback/);
    expect(() => resolveEnv({ target: "emulator" }, { SYNTH_IDENTITY_TOOLKIT_BASE: "https://identitytoolkit.googleapis.com/v1" })).toThrow(/loopback/);
    expect(resolveEnv({ target: "emulator" }, { FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099" }).identityToolkitBase)
      .toBe("http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1");
  });

  it("prod URL cannot be redirected; emulator signer refused on prod", () => {
    expect(() => resolveEnv({ target: "prod" }, { SYNTH_ALLOW_PROD: "1", SYNTH_API_BASE: "https://evil.example/api" })).toThrow(/cannot change/);
    expect(() => resolveEnv({ target: "prod" }, { SYNTH_ALLOW_PROD: "1", SYNTH_SIGNER: "emulator" })).toThrow(/unsigned/);
    expect(() => resolveEnv({ target: "prod" }, { SYNTH_ALLOW_PROD: "1", SYNTH_SIGNER: "magic" })).toThrow(/SYNTH_SIGNER/);
    expect(() => resolveEnv({ target: "staging" as any }, {})).toThrow(/unknown target/);
  });

  it("relay must be https; the API key override never shows in JSON", () => {
    expect(() => resolveEnv({ target: "emulator" }, { SYNTH_RELAY_BASE: "http://api.example.com" })).toThrow(/https/);
    const env = resolveEnv({ target: "emulator" }, { SYNTH_RELAY_BASE: "https://api.example.com/", SYNTH_FIREBASE_API_KEY: "AIzaSECRET" });
    expect(env.relayBase).toBe("https://api.example.com");
    expect(env.firebaseApiKey).toBe("AIzaSECRET");
    expect(JSON.stringify(env)).not.toContain("AIzaSECRET");
    expect(Object.keys(env)).not.toContain("firebaseApiKey");
  });

  it("SOS drill is off unless SYNTH_SOS_DRILL=on", () => {
    expect(resolveEnv({ target: "emulator" }, {}).sosDrill).toBe(false);
    expect(resolveEnv({ target: "emulator" }, { SYNTH_SOS_DRILL: "true" }).sosDrill).toBe(false);
    expect(resolveEnv({ target: "emulator" }, { SYNTH_SOS_DRILL: "on" }).sosDrill).toBe(true);
  });

  it("isLoopbackUrl", () => {
    expect(isLoopbackUrl("http://localhost:5001/x")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:5001/x")).toBe(true);
    expect(isLoopbackUrl("https://us-central1-sweethome-b4e82.cloudfunctions.net/api")).toBe(false);
    expect(isLoopbackUrl("not a url")).toBe(false);
  });
});
