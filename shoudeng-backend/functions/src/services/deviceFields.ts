/**
 * Device readings the phone reports (heartbeat, SOS trigger, fall report), cleaned
 * before they are stored or shown to a guardian.
 *
 * Battery level is a fraction 0…1 (UIDevice.batteryLevel). iOS sends -1 when it does
 * not know; an old or foreign client may send a percent (80). Anything else (1.5, NaN,
 * text) is garbage: stored as null, never shown as "150 %".
 */

export const BATTERY_STATES = ["unknown", "unplugged", "charging", "full"] as const;
export type BatteryState = typeof BATTERY_STATES[number];

/**
 * 0…1 as sent; a whole number 2…100 is read as a percent (80 → 0.8); everything
 * else (negative, 1.5, 101, NaN, not a number) → null.
 */
export function cleanBatteryLevel(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  if (v >= 0 && v <= 1) return v;
  if (Number.isInteger(v) && v > 1 && v <= 100) return v / 100;
  return null;
}

/** One of BATTERY_STATES, or null for anything else ("melting", 3, …) */
export function cleanBatteryState(v: unknown): BatteryState | null {
  return typeof v === "string" && (BATTERY_STATES as readonly string[]).includes(v) ? v as BatteryState : null;
}
