/**
 * What a guardian sees of the person's timeline when the person hid their
 * location from them: the events stay (an SOS, a missed check-in, a timer that ran
 * out), the places named in them do not.
 */

/**
 * Timeline entry types whose text names a place (arrival place, home-timer
 * destination or label, itinerary cities and flight number), with the wording
 * shown instead to a guardian the person hid their location from.
 */
const PLACE_FREE_TEXT: Record<string, { description: string; keepDetail: boolean }> = {
  arrivalReport: { description: "已安全到达", keepDetail: false },
  homeTimerSet: { description: "设置了回家计时", keepDetail: true }, // detail = deadline
  homeTimerExpired: { description: "回家计时器已超时", keepDetail: false }, // detail = destination
  itineraryAdded: { description: "添加了行程", keepDetail: false }, // detail = flight number
};

export function withoutPlaces<T extends { type: string; description: string; detail: unknown }>(entry: T): T {
  const safe = PLACE_FREE_TEXT[entry.type];
  if (!safe) return entry;
  return { ...entry, description: safe.description, detail: safe.keepDetail ? entry.detail : null };
}
