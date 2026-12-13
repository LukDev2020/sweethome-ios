/**
 * Probe route catalog: every route the Express app serves, found at runtime (so a new
 * route is probed the day it is added), plus the input names each handler reads,
 * scraped from its source (req.body.x, { a, b } = req.body, req.query.x, :params).
 */
import * as fs from "fs";
import * as path from "path";

export type Method = "get" | "post" | "put" | "patch" | "delete";
export interface ProbeRoute {
  method: Method;
  /** Full path as mounted, e.g. /v1/trip/:tripId */
  path: string;
  /** Path relative to its router, as written in the source */
  local: string;
  file: string | null;
  params: string[];
  body: string[];
  query: string[];
}

/** "^\/v1\/family\/?(?=\/|$)" → "/v1/family" */
function mountPath(re: RegExp): string {
  const s = re.source
    .replace(/^\^/, "")
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, "")
    .replace(/\(\?=\\\/\|\$\)$/, "")
    .replace(/\\\//g, "/");
  return s === "/?" || s === "" ? "" : s;
}

interface Layer { route?: { path: string; methods: Record<string, boolean> }; name: string; handle: any; regexp: RegExp }

function walk(stack: Layer[], prefix: string, out: { method: Method; path: string; local: string; handle: any }[], routerHandle: any) {
  for (const layer of stack) {
    if (layer.route) {
      for (const m of Object.keys(layer.route.methods)) {
        if (!["get", "post", "put", "patch", "delete"].includes(m)) continue;
        out.push({ method: m as Method, path: (prefix + layer.route.path).replace(/\/+/g, "/"), local: layer.route.path, handle: routerHandle });
      }
    } else if (layer.name === "router" && layer.handle?.stack) {
      walk(layer.handle.stack, prefix + mountPath(layer.regexp), out, layer.handle);
    }
  }
}

const ROUTES_DIR = path.resolve(__dirname, "../../routes");

/** Which source file defines a router: match on its local paths. */
function sourceIndex(): { file: string; text: string }[] {
  return fs.readdirSync(ROUTES_DIR).filter((f) => f.endsWith(".ts"))
    .map((f) => ({ file: f, text: fs.readFileSync(path.join(ROUTES_DIR, f), "utf8") }));
}

/** The handler text for router.<method>("<local>", ...) up to the next router.<verb>( */
function handlerText(text: string, method: Method, local: string): string | null {
  const esc = local.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\.${method}\\(\\s*["'\`]${esc}["'\`]`);
  const m = re.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length);
  const next = rest.search(/\n\s*(router|r)\.(get|post|put|patch|delete|use)\(/);
  return next < 0 ? rest : rest.slice(0, next);
}

function scrape(src: string, obj: "body" | "query"): string[] {
  const names = new Set<string>();
  const direct = new RegExp(`req\\.${obj}\\??\\.([A-Za-z_][A-Za-z0-9_]*)`, "g");
  for (const m of src.matchAll(direct)) names.add(m[1]);
  const bracket = new RegExp(`req\\.${obj}\\??\\.?\\[\\s*["']([A-Za-z_][A-Za-z0-9_]*)["']`, "g");
  for (const m of src.matchAll(bracket)) names.add(m[1]);
  const destr = new RegExp(`\\{([^{}]+)\\}\\s*=\\s*(?:\\(?\\s*)?req\\.${obj}`, "g");
  for (const m of src.matchAll(destr)) {
    for (const part of m[1].split(",")) {
      const n = part.trim().split(/[:=\s]/)[0].replace(/^\.\.\./, "");
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) names.add(n);
    }
  }
  // const body = req.body ... body.x
  const alias = new RegExp(`(?:const|let)\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*(?::[^=]+)?=\\s*(?:\\(?)req\\.${obj}\\b`, "g");
  for (const a of src.matchAll(alias)) {
    for (const m of src.matchAll(new RegExp(`\\b${a[1]}\\??\\.([A-Za-z_][A-Za-z0-9_]*)`, "g"))) names.add(m[1]);
  }
  for (const n of ["length", "toString", "map", "filter", "constructor"]) names.delete(n);
  return [...names].sort();
}

export function catalog(app: any): ProbeRoute[] {
  const raw: { method: Method; path: string; local: string; handle: any }[] = [];
  walk(app._router.stack, "", raw, null);
  const sources = sourceIndex();
  const seen = new Set<string>();
  const out: ProbeRoute[] = [];
  for (const r of raw) {
    const key = `${r.method} ${r.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // The file whose router has this exact local path for this method
    let file: string | null = null;
    let text: string | null = null;
    for (const s of sources) {
      const h = handlerText(s.text, r.method, r.local);
      if (h !== null) {
        // several files can share a local path ("/"): prefer the one mounted here
        const base = s.file.replace(/\.ts$/, "").toLowerCase();
        const mountHint = r.path.toLowerCase().replace(/[^a-z]/g, "");
        if (file === null || mountHint.includes(base.replace(/[^a-z]/g, ""))) { file = s.file; text = h; }
      }
    }
    out.push({
      method: r.method, path: r.path, local: r.local, file,
      params: [...r.path.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]),
      body: text ? scrape(text, "body") : [],
      query: text ? scrape(text, "query") : [],
    });
  }
  return out;
}
