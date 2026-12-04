/**
 * Output: one JSON line per step and per journey on stdout (Cloud Logging turns them
 * into log-based metrics, design §9), a summary (runs, failures, p50/p95, SLO
 * breaches) and a human table for people running it by hand.
 */
import * as fs from "fs";
import * as path from "path";
import type { Emit, JourneyResult, StepLine } from "./assert";

export function jsonLineEmitter(write: (s: string) => void = (s) => process.stdout.write(s)): Emit {
  return (line) => write(JSON.stringify(line) + "\n");
}

export function collectingEmitter(): Emit & { lines: Array<StepLine | JourneyResult> } {
  const lines: Array<StepLine | JourneyResult> = [];
  const emit = ((line: StepLine | JourneyResult) => { lines.push(line); }) as Emit & { lines: typeof lines };
  emit.lines = lines;
  return emit;
}

/** Nearest-rank percentile (p in 0–100); undefined for no values. */
export function percentile(values: number[], p: number): number | undefined {
  if (!values.length) return undefined;
  const s = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * s.length);
  return s[Math.min(s.length, Math.max(1, rank)) - 1];
}

export interface JourneySummary {
  journey: string;
  runs: number;
  failures: number;
  steps: number;
  failed_steps: Record<string, number>;
  p50_ms?: number;
  p95_ms?: number;
  slo_breaches: number;
}

export interface Summary {
  generated_at: string;
  journeys: JourneySummary[];
}

/** Aggregate step and journey lines (one run or a day of them). */
export function summarize(lines: Array<StepLine | JourneyResult>): Summary {
  const by = new Map<string, { results: JourneyResult[]; steps: StepLine[] }>();
  const get = (j: string) => {
    if (!by.has(j)) by.set(j, { results: [], steps: [] });
    return by.get(j)!;
  };
  for (const l of lines) {
    if ("journey_result" in l) get(l.journey_result).results.push(l);
    else get(l.journey).steps.push(l);
  }
  const journeys: JourneySummary[] = [];
  for (const [journey, { results, steps }] of by) {
    const lat = steps.map((s) => s.latency_ms).filter((n): n is number => typeof n === "number");
    const failed: Record<string, number> = {};
    for (const s of steps) if (!s.ok && !s.known_failing && !s.advisory) failed[s.step] = (failed[s.step] ?? 0) + 1;
    journeys.push({
      journey,
      runs: results.length,
      failures: results.filter((r) => !r.ok).length,
      steps: steps.length,
      failed_steps: failed,
      p50_ms: percentile(lat, 50),
      p95_ms: percentile(lat, 95),
      slo_breaches: steps.filter((s) => s.slo_met === false).length,
    });
  }
  journeys.sort((a, b) => a.journey.localeCompare(b.journey));
  return { generated_at: new Date().toISOString(), journeys };
}

/** Display width: CJK / full-width characters take two columns. */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    w += (c >= 0x1100 && (c <= 0x115f || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6))) ? 2 : 1;
  }
  return w;
}

const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - displayWidth(s)));

/** Plain-text table (fits a terminal, a chat message or an email). */
export function renderTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(displayWidth(h), ...rows.map((r) => displayWidth(r[i] ?? ""))));
  const line = (cells: string[]) => cells.map((c, i) => pad(c ?? "", widths[i])).join("  ").trimEnd();
  return [line(headers), widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(line)].join("\n");
}

export function renderSteps(steps: StepLine[]): string {
  return renderTable(
    ["step", "result", "status", "latency", "slo", "note"],
    steps.map((s) => [
      s.step,
      s.ok ? "PASS" : s.known_failing ? "KNOWN" : s.advisory ? "WARN" : "FAIL",
      s.status != null ? String(s.status) : "",
      s.latency_ms != null ? `${s.latency_ms} ms` : "",
      s.slo_ms != null ? (s.slo_met ? `<= ${s.slo_ms}` : `> ${s.slo_ms}`) : "",
      noteFor(s),
    ]),
  );
}

function noteFor(s: StepLine): string {
  if (s.error) return s.error.slice(0, 80);
  if (s.checks?.length) {
    return s.checks.map((c) => `${c.name}: got ${short(c.actual)}${c.expected !== undefined ? `, want ${short(c.expected)}` : ""}`).join("; ").slice(0, 100);
  }
  if (s.known_failing) return s.known_failing;
  if (s.advisory) return s.advisory;
  return "";
}

const short = (v: unknown) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > 40 ? s.slice(0, 37) + "..." : String(s);
};

export function renderSummary(sum: Summary): string {
  return renderTable(
    ["journey", "runs", "failed", "steps", "p50", "p95", "slo breaches"],
    sum.journeys.map((j) => [
      j.journey, String(j.runs), String(j.failures), String(j.steps),
      j.p50_ms != null ? `${j.p50_ms} ms` : "", j.p95_ms != null ? `${j.p95_ms} ms` : "", String(j.slo_breaches),
    ]),
  );
}

/** Daily summary file (the Cloud Run Job copies it to GCS, WP7). */
export function writeSummary(dir: string, sum: Summary, day = sum.generated_at.slice(0, 10)): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${day}.json`);
  fs.writeFileSync(file, JSON.stringify(sum, null, 2) + "\n");
  return file;
}

/** HK mode: post a failure straight to Slack (the box has no GCP credentials). */
export async function postSlack(webhookUrl: string, text: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (!/^https:\/\/hooks\.slack\.com\//.test(webhookUrl)) throw new Error("not a Slack webhook URL");
  const r = await fetchImpl(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  return r.ok;
}
