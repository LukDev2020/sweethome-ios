/**
 * The GPS traces in traces/*.gpx, generated from route definitions so they can be
 * re-made and checked (`npm run traces`; test/traces.test.ts fails if a committed
 * file drifts from its definition).
 *
 * Coordinates are WGS-84 (what CoreLocation reports), taken from public landmark
 * positions (OpenStreetMap / Wikipedia GeoHack, both WGS-84). Accuracy of each anchor
 * is roughly ±50–100 m; legs between anchors are straight lines, not snapped to the
 * street network. That is enough for the backend (which only sums distances and
 * averages speeds) and keeps the traces honest: no AMap / Baidu (GCJ-02 / BD-09) data.
 *
 * Timing: every leg has a speed (m/s) and an optional stop at its end (lights, a
 * station). A `gap` leg is driven but has no fixes (tunnel): the GPX starts a new
 * <trkseg> after it, and the replay emits nothing for that stretch.
 */
import { LatLng, distance, lerp } from "./geo";

export interface Leg {
  to: LatLng;
  /** m/s while moving along this leg */
  speed: number;
  /** seconds standing still at `to` */
  dwellAfter?: number;
  /** no GPS fixes while on this leg (tunnel) */
  gap?: boolean;
  /** the gap lasts this long instead of length/speed (seconds) */
  gapSeconds?: number;
}

export interface RouteDef {
  file: string;
  name: string;
  description: string;
  city: "shanghai" | "toronto" | "montreal" | "paris" | "tokyo";
  /** What the trace models (the replay's activityType, if it sends one) */
  activity: "walking" | "cycling" | "automotive" | "train";
  start: LatLng;
  legs: Leg[];
}

/** A trace point as written to / read from GPX: time in ms from the trace start. */
export interface TracePoint extends LatLng {
  t: number;
  ele: number | null;
}

export interface Trace {
  name: string;
  description: string;
  /** One array per <trkseg>; the time between segments is a GPS gap. */
  segments: TracePoint[][];
}

const ll = (latitude: number, longitude: number): LatLng => ({ latitude, longitude });

/** Fixed epoch so regenerated files are byte-identical. The replay rebases to "now". */
export const TRACE_EPOCH_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

/** Seconds between generated <trkpt>s while moving (the replay resamples to 1 Hz). */
const SAMPLE_EVERY_SEC = 5;

export const ROUTES: RouteDef[] = [
  {
    file: "shanghai-walk-jingan-peoples-square.gpx",
    name: "Shanghai walk: Jing'an Temple to People's Square",
    description: "Along Nanjing West Road, 1.3 m/s, two waits at lights. WGS-84.",
    city: "shanghai",
    activity: "walking",
    start: ll(31.2236, 121.4456), // Jing'an Temple
    legs: [
      { to: ll(31.2283, 121.4554), speed: 1.3, dwellAfter: 40 }, // Nanjing W Rd x Shaanxi N Rd (Plaza 66)
      { to: ll(31.2292, 121.4592), speed: 1.3 }, // Nanjing West Road station
      { to: ll(31.2326, 121.4680), speed: 1.3, dwellAfter: 30 }, // Nanjing W Rd x Chengdu N Rd
      { to: ll(31.2333, 121.4720), speed: 1.3 }, // Nanjing W Rd x Huangpi N Rd
      { to: ll(31.2316, 121.4737), speed: 1.2 }, // People's Square
    ],
  },
  {
    file: "shanghai-ebike-jingan-loop.gpx",
    name: "Shanghai e-bike loop around Jing'an",
    description: "Rider, 5 m/s, stops at lights at each corner. WGS-84.",
    city: "shanghai",
    activity: "cycling",
    start: ll(31.2236, 121.4456), // Jing'an Temple
    legs: [
      { to: ll(31.2283, 121.4554), speed: 5, dwellAfter: 25 }, // Plaza 66
      { to: ll(31.2225, 121.4575), speed: 5, dwellAfter: 25 }, // Shaanxi N Rd x Yan'an Rd
      { to: ll(31.2200, 121.4440), speed: 5, dwellAfter: 25 }, // Yan'an Rd x Huashan Rd
      { to: ll(31.2236, 121.4456), speed: 5 }, // back to Jing'an Temple
    ],
  },
  {
    file: "shanghai-drive-xuhui-lujiazui.gpx",
    name: "Shanghai drive: Xuhui to Lujiazui",
    description: "Car along the Yan'an elevated road, 0-16 m/s, Yan'an East Road tunnel = 90 s with no fixes. WGS-84.",
    city: "shanghai",
    activity: "automotive",
    start: ll(31.2155, 121.4205), // J4 "SYNTH home"
    legs: [
      { to: ll(31.2180, 121.4350), speed: 9, dwellAfter: 40 },
      { to: ll(31.2205, 121.4470), speed: 14 },
      { to: ll(31.2225, 121.4575), speed: 16 },
      { to: ll(31.2280, 121.4720), speed: 15 },
      { to: ll(31.2330, 121.4870), speed: 8, dwellAfter: 30 }, // Yan'an East Rd tunnel, Puxi side
      { to: ll(31.2378, 121.4975), speed: 12, gap: true, gapSeconds: 90 }, // tunnel under the Huangpu
      { to: ll(31.2397, 121.4998), speed: 6 }, // J4 "SYNTH office" (Lujiazui)
    ],
  },
  {
    file: "toronto-bike-union-highpark.gpx",
    name: "Toronto bike: Union Station to High Park",
    description: "Along Queen Street West, 5 m/s, stops at lights. WGS-84.",
    city: "toronto",
    activity: "cycling",
    start: ll(43.6453, -79.3806), // Union Station
    legs: [
      { to: ll(43.6488, -79.3966), speed: 5, dwellAfter: 30 }, // Queen x Spadina
      { to: ll(43.6472, -79.4038), speed: 5 }, // Queen x Bathurst
      { to: ll(43.6424, -79.4277), speed: 5, dwellAfter: 30 }, // Queen x Dufferin
      { to: ll(43.6397, -79.4463), speed: 5 }, // Queen x Roncesvalles
      { to: ll(43.6465, -79.4637), speed: 4.5 }, // High Park
    ],
  },
  {
    file: "montreal-walk-oldport.gpx",
    name: "Montreal walk: Notre-Dame Basilica to the Old Port Clock Tower",
    description: "Old Montreal, 1.3 m/s. WGS-84.",
    city: "montreal",
    activity: "walking",
    start: ll(45.5045, -73.5562), // Notre-Dame Basilica
    legs: [
      { to: ll(45.5086, -73.5537), speed: 1.3 }, // Notre-Dame St x Place Jacques-Cartier
      { to: ll(45.5071, -73.5513), speed: 1.2, dwellAfter: 20 }, // Place Jacques-Cartier x Rue de la Commune
      { to: ll(45.5124, -73.5458), speed: 1.3 }, // Clock Tower
    ],
  },
  {
    file: "paris-walk-marais.gpx",
    name: "Paris walk: Hotel de Ville through the Marais to Centre Pompidou",
    description: "Rue de Rivoli, Place des Vosges, Musee Picasso, 1.3 m/s. WGS-84.",
    city: "paris",
    activity: "walking",
    start: ll(48.8565, 2.3524), // Hotel de Ville
    legs: [
      { to: ll(48.8552, 2.3610), speed: 1.3, dwellAfter: 20 }, // Saint-Paul
      { to: ll(48.8556, 2.3656), speed: 1.3 }, // Place des Vosges
      { to: ll(48.8598, 2.3624), speed: 1.3 }, // Musee Picasso
      { to: ll(48.8607, 2.3522), speed: 1.3 }, // Centre Pompidou
    ],
  },
  {
    file: "tokyo-train-shibuya-shinjuku.gpx",
    name: "Tokyo train: Shibuya to Shinjuku (Yamanote line)",
    description: "12 m/s between stations, 30 s station stops (future transit mode). WGS-84.",
    city: "tokyo",
    activity: "train",
    start: ll(35.6580, 139.7016), // Shibuya
    legs: [
      { to: ll(35.6702, 139.7027), speed: 12, dwellAfter: 30 }, // Harajuku
      { to: ll(35.6831, 139.7020), speed: 12, dwellAfter: 30 }, // Yoyogi
      { to: ll(35.6896, 139.7006), speed: 12 }, // Shinjuku
    ],
  },
];

/** Turn a route definition into timed trace points (segments split at gaps). */
export function buildTrace(def: RouteDef): Trace {
  const segments: TracePoint[][] = [];
  let current: TracePoint[] = [];
  let t = 0;
  let pos = def.start;
  const push = (p: LatLng, time: number) => current.push({ latitude: p.latitude, longitude: p.longitude, t: Math.round(time), ele: null });
  push(pos, t);

  for (const leg of def.legs) {
    const len = distance(pos, leg.to);
    if (leg.gap) {
      // No fixes inside; the next segment starts at the far end
      t += (leg.gapSeconds ?? len / leg.speed) * 1000;
      segments.push(current);
      current = [];
      push(leg.to, t);
    } else {
      const legSec = len / leg.speed;
      const n = Math.max(1, Math.ceil(legSec / SAMPLE_EVERY_SEC));
      for (let i = 1; i <= n; i++) push(lerp(pos, leg.to, i / n), t + (legSec * 1000 * i) / n);
      t += legSec * 1000;
    }
    if (leg.dwellAfter) {
      t += leg.dwellAfter * 1000;
      push(leg.to, t);
    }
    pos = leg.to;
  }
  segments.push(current);
  return { name: def.name, description: def.description, segments };
}

const fmt = (n: number) => n.toFixed(6);

/** GPX 1.1, one <trk>, one <trkseg> per GPS-covered stretch. */
export function traceToGpx(trace: Trace): string {
  const lines: string[] = [];
  lines.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  lines.push(`<gpx version="1.1" creator="shoudeng-synthetics" xmlns="http://www.topografix.com/GPX/1/1">`);
  lines.push(`  <metadata><name>${escapeXml(trace.name)}</name><desc>${escapeXml(trace.description)}</desc></metadata>`);
  lines.push(`  <trk>`);
  lines.push(`    <name>${escapeXml(trace.name)}</name>`);
  for (const seg of trace.segments) {
    lines.push(`    <trkseg>`);
    for (const p of seg) {
      const ele = p.ele != null ? `<ele>${p.ele.toFixed(1)}</ele>` : "";
      const time = new Date(TRACE_EPOCH_MS + p.t).toISOString();
      lines.push(`      <trkpt lat="${fmt(p.latitude)}" lon="${fmt(p.longitude)}">${ele}<time>${time}</time></trkpt>`);
    }
    lines.push(`    </trkseg>`);
  }
  lines.push(`  </trk>`);
  lines.push(`</gpx>`);
  return lines.join("\n") + "\n";
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
