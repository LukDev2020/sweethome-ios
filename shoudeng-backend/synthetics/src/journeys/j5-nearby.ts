/**
 * J5 Nearby alerts (design §6 J5, hourly, read-only: the route stores nothing).
 *
 *   GET /v1/nearby/alerts?lat=…&lng=…&radiusKm=30 for Shanghai, Toronto and London
 *   → 200 in < 8 s, shape {radiusKm, updatedAt, coverage{disaster,traffic,crime}, alerts[]}
 *
 * Upstreams (services/nearbyAlerts.ts): USGS + GDACS everywhere (disaster), TomTom only
 * with a key (traffic: "noData" without one is expected), police.uk / Toronto open data
 * for crime there. A missing source means that upstream failed or changed: reported as
 * an advisory step (WARN) — the alert policy pages after 3 runs in a row, not on one.
 */
import { check } from "../assert";
import type { NearbyBody } from "../api";
import type { Journey, JourneyContext } from "./types";
import { recorderFor, signIn } from "./util";

export const NEARBY_BOT = "synthbot-sh-person-1";

export interface NearbyPlace {
  name: string;
  lat: number;
  lng: number;
  /** Sources that must answer here */
  disaster: string[];
  crime: string | null;
}

export const NEARBY_PLACES: NearbyPlace[] = [
  { name: "shanghai", lat: 31.2304, lng: 121.4737, disaster: ["USGS", "GDACS"], crime: null },
  { name: "toronto", lat: 43.6532, lng: -79.3832, disaster: ["USGS", "GDACS"], crime: "Toronto Police open data" },
  { name: "london", lat: 51.5074, lng: -0.1278, disaster: ["USGS", "GDACS"], crime: "police.uk" },
];

const STATUSES = ["found", "clear", "noData"];

export const nearby: Journey = {
  name: "nearby",
  id: "J5",
  summary: "nearby alerts for 3 cities: latency, shape, upstream coverage",
  plan({ env }) {
    return [
      `sign in ${NEARBY_BOT}`,
      ...NEARBY_PLACES.map((p) => `GET ${env.apiBase}/v1/nearby/alerts?lat=${p.lat}&lng=${p.lng}&radiusKm=30 → 200 < 8 s; ` +
        `disaster from ${p.disaster.join(" + ")}${p.crime ? `, crime from ${p.crime}` : ""} (missing source = WARN)`),
    ];
  },
  run: runNearby,
};

export function shapeChecks(b: NearbyBody | undefined) {
  const cov = b?.coverage;
  const alerts = Array.isArray(b?.alerts) ? b!.alerts : null;
  return [
    check.equals("radiusKm", b?.radiusKm, 30),
    check.isoTime("updatedAt", b?.updatedAt),
    check.truthy("coverage has disaster/traffic/crime", !!cov && ["disaster", "traffic", "crime"].every((c) =>
      STATUSES.includes((cov as Record<string, { status: string }>)[c]?.status) && Array.isArray((cov as Record<string, { sources: unknown }>)[c]?.sources))),
    check.truthy("alerts is a list (≤ 20)", !!alerts && alerts.length <= 20),
    check.truthy("alerts well formed", !!alerts && alerts.every((a) =>
      typeof a.id === "string" && ["disaster", "traffic", "crime"].includes(a.category) && typeof a.kind === "string" &&
      [1, 2, 3].includes(a.severity) && typeof a.distanceKm === "number" && typeof a.source === "string")),
  ];
}

async function runNearby(ctx: JourneyContext) {
  const rec = recorderFor("nearby", ctx);
  const bot = await signIn(rec, ctx, NEARBY_BOT, "bot");
  if (!bot) return rec.finish({ aborted: "sign-in" });
  const states: Record<string, unknown> = {};
  for (const p of NEARBY_PLACES) {
    const r = await bot.client.nearby(p.lat, p.lng, 30);
    rec.record(`nearby_${p.name}`, { res: r, checks: [check.status(r, 200), ...shapeChecks(r.body)], slo: "nearby" });
    if (r.status !== 200 || !r.body?.coverage) continue;
    const cov = r.body.coverage;
    states[p.name] = { disaster: cov.disaster.status, traffic: cov.traffic.status, crime: cov.crime.status, alerts: r.body.alerts.length };
    const missing = p.disaster.filter((s) => !cov.disaster.sources.includes(s));
    const crimeMissing = p.crime && !cov.crime.sources.includes(p.crime) ? [p.crime] : [];
    rec.record(`upstreams_${p.name}`, {
      checks: [check.equals("missing disaster sources", missing, []), check.equals("missing crime source", crimeMissing, [])],
      advisory: missing.length || crimeMissing.length ? `upstream not answering: ${[...missing, ...crimeMissing].join(", ")}` : undefined,
      detail: { disaster: cov.disaster.sources, crime: cov.crime.sources, traffic: cov.traffic.status },
    });
  }
  return rec.finish({ coverage: states });
}
