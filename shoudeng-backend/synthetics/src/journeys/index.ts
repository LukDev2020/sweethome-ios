import { canary } from "./j0-canary";
import { liveTrack, liveTrackToronto } from "./j1-live-track";
import { location, locationToronto } from "./j2-location";
import { checkinTimer } from "./j3-checkin-timer";
import { autoTrip } from "./j4-auto-trip";
import { nearby } from "./j5-nearby";
import { crew } from "./j6-crew";
import { sosDrill } from "./j7-sos-drill";
import { reach } from "./j8-reach";
import { cleanup } from "./j9-cleanup";
import type { Journey } from "./types";

export const JOURNEYS: Journey[] = [
  canary, liveTrack, liveTrackToronto, location, locationToronto, checkinTimer, autoTrip, nearby, crew, sosDrill, reach, cleanup,
];

/**
 * Suites = the design's cadences (§3): one process, shared sign-ins. Suite names never
 * clash with journey names (`synth run canary` is J0 alone).
 *   every-5-min   J0 + J2
 *   every-30-min  J1
 *   hourly        J3 J4 J5 J6 (+ the Toronto variants of J1 / J2)
 *   twice-daily   J7 (refuses unless SYNTH_SOS_DRILL=on and WP1 is live)
 *   daily         J9 (04:00 UTC)
 */
export const SUITES: Record<string, string[]> = {
  "every-5-min": ["canary", "location"],
  "every-30-min": ["live"],
  hourly: ["checkin", "auto", "nearby", "crew", "live-toronto", "location-toronto"],
  "twice-daily": ["sos"],
  daily: ["cleanup"],
};

/** Kept for `synth list`: nothing is planned any more, everything above is built. */
export const PLANNED: Record<string, string> = {};

export function findJourney(name: string): Journey | undefined {
  return JOURNEYS.find((j) => j.name === name) ?? JOURNEYS.find((j) => j.id.toLowerCase() === name.toLowerCase());
}

/** A journey name, a suite name or a comma list of either → the journeys to run, in order. */
export function resolveRun(name: string): Journey[] | undefined {
  const out: Journey[] = [];
  for (const part of name.split(",").map((s) => s.trim()).filter(Boolean)) {
    const j = findJourney(part);
    const suite = SUITES[part];
    if (j) out.push(j);
    else if (suite) out.push(...suite.map((n) => findJourney(n)!));
    else return undefined;
  }
  return out.length ? out : undefined;
}
