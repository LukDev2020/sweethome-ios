/**
 * Validator solver: turn a plausible request into one the route accepts, by reading its
 * 400 messages. A field the message names is added, dropped or given another value —
 * values the message lists ("must be one of a, b or c") first, then common shapes.
 * Item shapes for array fields come from ARRAY_ITEMS. A request that gets through is what
 * the probes build on: hostile values then reach the code behind the validator, and a
 * stranger's copy of it reaches the authorization check.
 */
import { plausible } from "./values";

const DROP = Symbol("drop");
const iso = (ms: number) => new Date(ms).toISOString();
let serial = 0;
export const freshId = (prefix = "probe") => `${prefix}-${Date.now().toString(36)}-${(serial++).toString(36).padStart(4, "0")}`;

/** One valid item for array fields, by field name */
export function arrayItems(field: string): unknown[] | undefined {
  const now = Date.now();
  const at = { latitude: 10.5, longitude: 20.5, accuracy: 8 };
  switch (field) {
    case "points": return [{ ...at, timestamp: iso(now - 20_000), seq: 0 }, { ...at, latitude: 10.5001, timestamp: iso(now - 10_000), seq: 1 }];
    case "visits": return [{ clientVisitId: freshId("visit"), arrivalTime: iso(now - 7_200_000), departureTime: iso(now - 3_600_000), ...at, placeName: "Probe Cafe" }];
    case "reports": return [{ ...at, timestamp: iso(now - 30_000) }];
    case "records": return [{ item: "probe.check", copyVersion: "v1.0", action: "granted", at: iso(now), appVersion: "probe", locale: "en", deviceId: "probe" }];
    case "sightings": return [{ tagId: "probe-tag", rssi: -60, ...at, timestamp: iso(now - 5_000) }];
    case "members": return [{ name: "Probe Member", phone: "+14165550999" }];
    case "times": return [{ hour: 9, minute: 0 }];
    case "slots": return [{ dayOfWeek: 1, startHour: 9, endHour: 17 }];
    case "mediaURLs": return [];
    case "allergies": case "medications": case "conditions": case "keywords": return ["probe"];
    default: return undefined;
  }
}

/** Field names a 400 message mentions */
function mentioned(msg: string): string[] {
  const names = new Set<string>();
  for (const m of msg.matchAll(/\b([a-z][a-zA-Z0-9]*)(?:\.[a-zA-Z]+)?\b/g)) {
    const w = m[1];
    if (/[A-Z]/.test(w) || /^(name|type|kind|code|text|note|points|visits|reports|records|sightings|members|times|slots|latitude|longitude|deadline|personId|userId|action|outcome|response|resolution|change|allowed|enabled|radius|country|title|body|severity|data|parts|seq|destination|eta|mode|label|role|token|id|minutes|duration|accept|paused|platform|environment|reason|status|phone|email|locale|version|signature|key|url)$/.test(w)) names.add(w);
  }
  return [...names];
}

/** Values a message offers: "must be one of a, b, c" / "must be a, b or c" / "must be set, changed or removed" */
function offered(msg: string): string[] {
  const m = /(?:one of|must be|either)\s+([A-Za-z0-9_ ,/|-]+?)(?:[;.)]|$| \(| and | for )/.exec(msg);
  if (!m) return [];
  return m[1].split(/,|\bor\b|\|/).map((s) => s.trim()).filter((s) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(s) && !/^(a|an|the|true|false|ISO|string|number|array|object|between|at|valid|set|of)$/.test(s) || /^(set|true|false)$/.test(s));
}

function candidates(field: string, msg: string): unknown[] {
  const now = Date.now();
  const list: unknown[] = [];
  for (const v of offered(msg)) list.push(v === "true" ? true : v === "false" ? false : v);
  const items = arrayItems(field);
  if (items) list.push(items);
  if (/radius/.test(field) || /metres|meters/.test(msg)) list.push(200);
  if (/Id$|^id$/.test(field) || /Invalid \w*Id/.test(msg)) list.push(freshId(field.replace(/Id$/, "") || "id"));
  if (/date|time|At$|ISO/i.test(field + msg)) list.push(iso(now + 3_600_000), iso(now - 3_600_000));
  list.push(plausible(field), true, false, 5, 200, 0.5, "CA", "en", "probe", [], {}, DROP);
  return list;
}

export interface Sent { status: number; text: string }

/**
 * Solve body for one route. `send` makes the call; returns the best body found and the
 * status it got (2xx when solved).
 */
export async function solve(send: (body: Record<string, unknown>) => Promise<Sent>, start: Record<string, unknown>, maxTries = 40): Promise<{ body: Record<string, unknown>; status: number; text: string; tries: number }> {
  let cur: Record<string, unknown> = { ...start };
  for (const [k, v] of Object.entries(cur)) {
    const items = arrayItems(k);
    if (items && Array.isArray(v) && v.length === 0) cur[k] = items;
  }
  let r = await send(cur);
  let tries = 1;
  const tried = new Set<string>();
  while (r.status === 400 && tries < maxTries) {
    const msg = (() => { try { return String(JSON.parse(r.text).error ?? r.text); } catch { return r.text; } })();
    const fields = mentioned(msg).filter((f) => !tried.has(`${f}|${msg}`));
    if (!fields.length) break;
    let improved = false;
    for (const f of fields) {
      tried.add(`${f}|${msg}`);
      // "a, b and c are required": add every missing one at once
      if (/required/.test(msg)) {
        const missing = mentioned(msg).filter((x) => !(x in cur));
        if (missing.length) {
          const next = { ...cur };
          for (const x of missing) next[x] = arrayItems(x) ?? plausible(x);
          const r2 = await send(next); tries++;
          if (r2.status !== 400 || r2.text !== r.text) { cur = next; r = r2; improved = true; break; }
        }
      }
      for (const c of candidates(f, msg)) {
        const next = { ...cur };
        if (c === DROP) delete next[f]; else next[f] = c;
        const r2 = await send(next); tries++;
        if (r2.status !== 400 || r2.text !== r.text) { cur = next; r = r2; improved = true; break; }
        if (tries >= maxTries) break;
      }
      if (improved || tries >= maxTries) break;
    }
    if (!improved) break;
  }
  return { body: cur, status: r.status, text: r.text, tries };
}

import { A, call, WorldIds } from "./world";
import { aIdsFor, isIdField } from "./values";
import type { ProbeRoute } from "./routes";

export interface Home { caller: string; body: Record<string, unknown> | undefined; query: Record<string, string>; path: string; status: number; text: string }

function ownValue(name: string, ids: WorldIds): unknown {
  const a = aIdsFor(name, ids);
  return a.length ? a[0] : isIdField(name) ? "probe-x" : plausible(name);
}

export function ownPath(r: ProbeRoute, ids: WorldIds): string {
  let p = r.path;
  for (const name of r.params) {
    const v = aIdsFor(name, ids)[0] ?? (name === "countryCode" ? "CA" : name === "lang" ? "en" : "probe-x");
    p = p.replace(`:${name}`, encodeURIComponent(v));
  }
  return p;
}

const withQuery = (p: string, q: Record<string, string>) => {
  const s = new URLSearchParams(q).toString();
  return s ? `${p}?${s}` : p;
};

/**
 * The request family A's own person or guardian makes to this route that gets through
 * (or the furthest it got). The person is tried first, then the guardian.
 */
export async function solveRoute(app: any, r: ProbeRoute, ids: WorldIds): Promise<Home> {
  const p = ownPath(r, ids);
  let best: Home | null = null;
  for (const caller of [A.person, A.guardian]) {
    let home: Home;
    if (r.method === "get" || r.method === "delete") {
      const q0: Record<string, unknown> = Object.fromEntries(r.query.map((k) => [k, ownValue(k, ids)]));
      const s = await solve(async (q) => {
        const res = await call(app, caller, r.method, withQuery(p, Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)]))));
        return { status: res.status, text: res.text ?? "" };
      }, q0, 25);
      home = { caller, body: undefined, query: Object.fromEntries(Object.entries(s.body).map(([k, v]) => [k, String(v)])), path: p, status: s.status, text: s.text };
    } else {
      const fields = r.body.length ? r.body : [];
      const b0: Record<string, unknown> = Object.fromEntries(fields.map((f) => [f, ownValue(f, ids)]));
      const q: Record<string, string> = Object.fromEntries(r.query.map((k) => [k, String(ownValue(k, ids))]));
      const s = await solve(async (b) => {
        const res = await call(app, caller, r.method, withQuery(p, q), b);
        return { status: res.status, text: res.text ?? "" };
      }, b0, 40);
      home = { caller, body: s.body, query: q, path: p, status: s.status, text: s.text };
    }
    if (home.status >= 200 && home.status < 300) return home;
    const rank = (h: Home) => (h.status === 400 ? 0 : h.status >= 500 ? 1 : 2);
    if (!best || rank(home) > rank(best)) best = home;
  }
  return best!;
}
