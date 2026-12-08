import { hhmm, isValidTimeZone } from "./localTime";

/**
 * A clock time written into a push ("Mom is home safe · Chengdu 13:30 EST").
 *
 * The push is read by its recipient, so the time is in the RECIPIENT's zone. When the
 * person it is about lives in another zone (a guardian in Toronto, Mom in Chengdu), the
 * zone's short name is added so nobody reads it as the person's local time.
 * An unknown recipient zone falls back to the person's (then UTC), with no suffix.
 *
 * Shared rule for every push that carries a time (check-in here; the trips agent
 * applies the same rule in watchPush.ts — unify on this helper when merging).
 */
export function pushClockTime(date: Date, recipientTimeZone: unknown, personTimeZone: unknown): string {
  const recipient = isValidTimeZone(recipientTimeZone) ? recipientTimeZone : null;
  const person = isValidTimeZone(personTimeZone) ? personTimeZone : null;
  const zone = recipient ?? person ?? "UTC";
  const time = hhmm(date, zone);
  if (!recipient || !person || utcOffset(date, recipient) === utcOffset(date, person)) return time;
  return `${time} ${zoneAbbreviation(date, recipient)}`;
}

/** "GMT+08:00" style offset of `tz` at `date` (equal offsets = same wall clock) */
function utcOffset(date: Date, tz: string): string {
  return part(date, tz, "longOffset");
}

/** "EST", "PST", or "GMT+8" where no common abbreviation exists */
export function zoneAbbreviation(date: Date, tz: string): string {
  return part(date, tz, "short");
}

function part(date: Date, tz: string, style: "short" | "longOffset"): string {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: style })
      .formatToParts(date).find((p) => p.type === "timeZoneName")?.value ?? "UTC";
  } catch {
    return "UTC";
  }
}
