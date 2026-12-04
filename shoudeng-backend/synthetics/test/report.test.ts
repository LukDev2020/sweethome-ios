import { check, JourneyRecorder, deepEqual } from "../src/assert";
import { collectingEmitter, percentile, summarize, renderTable, renderSteps, renderSummary, displayWidth, writeSummary, postSlack } from "../src/report";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const res = (status: number, latencyMs: number, body: unknown = {}) =>
  ({ method: "GET" as const, path: "/x", status, ok: status < 300, body, text: "", latencyMs, totalMs: latencyMs, attempts: 1 });

describe("checks", () => {
  it("status / equals / within / ordering", () => {
    expect(check.status(res(200, 1), 200).ok).toBe(true);
    expect(check.status(res(403, 1), [200, 201])).toMatchObject({ ok: false, actual: 403, expected: [200, 201] });
    expect(check.equals("x", { a: [1, 2] }, { a: [1, 2] }).ok).toBe(true);
    expect(check.within("d", 1030, 1000, { pct: 0.03 }).ok).toBe(true);
    expect(check.within("d", 1031, 1000, { pct: 0.03 }).ok).toBe(false);
    expect(check.within("t", 9, 0, { abs: 10 }).ok).toBe(true);
    expect(check.within("n", NaN, 0, { abs: 10 }).ok).toBe(false);
    expect(check.ascending("ts", ["a", "b", "b", "c"]).ok).toBe(true);
    expect(check.ascending("ts", ["a", "c", "b"]).ok).toBe(false);
    expect(check.finiteNonNegative("v", -0.1).ok).toBe(false);
    expect(check.isoTime("t", "2026-12-04T09:00:00Z").ok).toBe(true);
    expect(check.oneOf("s", "normal", ["normal", "pendingCheckIn"]).ok).toBe(true);
    expect(deepEqual([1, { a: 2 }], [1, { a: 2 }])).toBe(true);
    expect(deepEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
  });
});

describe("JourneyRecorder", () => {
  it("records steps with SLOs, keeps known failures from failing the journey", async () => {
    const emit = collectingEmitter();
    const rec = new JourneyRecorder("location", { vantage: "laptop", target: "emulator", emit });
    rec.record("health", { res: res(200, 2000), slo: "health" });
    rec.record("report", { res: res(503, 10), checks: [check.status(res(503, 10), [200, 503])] });
    rec.record("offline_replay", { checks: [check.equals("newer kept", false, true)], knownFailing: "F1" });
    await rec.step("explodes", async () => { throw new Error("boom"); });
    const r = rec.finish();
    expect(emit.lines[0]).toMatchObject({ step: "health", ok: true, slo_ms: 1500, slo_met: false, latency_ms: 2000 });
    expect(r.ok).toBe(false);
    expect(r.failed_steps).toEqual(["explodes"]);
    expect(r.known_failing).toEqual(["offline_replay"]);
    expect(r.slo_breaches).toEqual(["health"]);
    expect(emit.lines[emit.lines.length - 1]).toBe(r);
  });
});

describe("summary + tables", () => {
  it("percentiles (nearest rank)", () => {
    expect(percentile([], 50)).toBeUndefined();
    expect(percentile([5], 95)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
  });

  it("summarizes a day of lines per journey", () => {
    const emit = collectingEmitter();
    for (let i = 0; i < 3; i++) {
      const rec = new JourneyRecorder("canary", { vantage: "cloudrun", target: "prod", emit });
      rec.record("health", { res: res(i === 2 ? 500 : 200, 100 * (i + 1)), slo: "health" });
      rec.finish();
    }
    const sum = summarize(emit.lines);
    expect(sum.journeys).toEqual([{
      journey: "canary", runs: 3, failures: 1, steps: 3, failed_steps: { health: 1 }, p50_ms: 200, p95_ms: 300, slo_breaches: 0,
    }]);
    expect(renderSummary(sum)).toMatch(/canary\s+3\s+1\s+3\s+200 ms\s+300 ms\s+0/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "synth-sum-"));
    const file = writeSummary(dir, sum, "2026-12-04");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).journeys[0].runs).toBe(3);
  });

  it("tables line up, CJK counts double", () => {
    expect(displayWidth("回家")).toBe(4);
    const t = renderTable(["a", "bb"], [["回家", "x"], ["y", "zz"]]);
    expect(t.split("\n")).toEqual(["a     bb", "----  --", "回家  x", "y     zz"]);
    const emit = collectingEmitter();
    const rec = new JourneyRecorder("j", { vantage: "v", target: "t", emit });
    rec.record("s1", { res: res(404, 12) });
    expect(renderSteps(rec.steps)).toMatch(/s1\s+FAIL\s+404\s+12 ms\s+status: got 404, want 200/);
  });

  it("Slack poster only talks to Slack webhooks", async () => {
    await expect(postSlack("https://evil.example/hook", "x")).rejects.toThrow(/not a Slack/);
    let body = "";
    const f = (async (_u: any, init: any) => { body = init.body; return new Response("ok", { status: 200 }); }) as typeof fetch;
    expect(await postSlack("https://hooks.slack.com/services/T/B/X", "canary FAIL", f)).toBe(true);
    expect(JSON.parse(body)).toEqual({ text: "canary FAIL" });
  });
});
