import { canary } from "./j0-canary";
import type { Journey } from "./types";

export const JOURNEYS: Journey[] = [canary];

/** Journeys of the design that later work packages add (design §12). */
export const PLANNED: Record<string, string> = {
  live: "J1 Live Track (WP4)",
  location: "J2 location sharing + staleness (WP4)",
  checkin: "J3 check-in + home timer (WP5)",
  auto: "J4 automatic trips / drop-off (WP6)",
  nearby: "J5 nearby alerts (WP6)",
  crew: "J6 crew mode (WP6)",
  sos: "J7 SOS drill (WP5, needs WP1 deployed + SYNTH_SOS_DRILL=on)",
  cleanup: "J9 cleanup + daily summary (WP4-6)",
};

export function findJourney(name: string): Journey | undefined {
  return JOURNEYS.find((j) => j.name === name || j.id.toLowerCase() === name.toLowerCase());
}
