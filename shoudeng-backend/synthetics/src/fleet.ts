/**
 * The bot fleet (design §4): config/bots.<target>.json. Only uids that start with
 * "synthbot-" are accepted — loading a file with any other uid throws, so neither the
 * journeys nor `synth provision` can ever act on a real account.
 *
 * Every bot is clearly a bot to anyone who sees it: display name "Bot <uid tail>".
 * No bot has a phone number (none is ever sent: custom-token sign-in has no phone).
 */
import * as fs from "fs";
import * as path from "path";
import { BOT_UID_PREFIX } from "./auth";
import type { Target } from "./env";
import type { LatLng } from "./geo";

export interface BotSpec {
  uid: string;
  role: "protected" | "guardian";
  city: string;
  tz: string;
  /** App language (zh-Hans, en, fr …); the API's push language is derived from it */
  language: string;
  /** Person(s) this bot looks after (a guardian link guardian → person) */
  guardianOf?: string[];
  autoTrips?: { enabled: boolean; shareWithGuardians: boolean };
  /** Crew name; the first bot listed with it creates the crew, the others join */
  crew?: string;
  journeys?: string[];
  note?: string;
}

export interface Fleet {
  bots: BotSpec[];
}

export class FleetError extends Error {}

export function isBotUid(uid: unknown): uid is string {
  return typeof uid === "string" && uid.startsWith(BOT_UID_PREFIX) && uid.length > BOT_UID_PREFIX.length && /^[a-z0-9-]+$/.test(uid);
}

/** Refuse anything that is not a bot uid (provisioning, links, journeys). */
export function assertBotUid(uid: unknown, what = "uid"): asserts uid is string {
  if (!isBotUid(uid)) throw new FleetError(`refusing ${what} "${String(uid)}": only ${BOT_UID_PREFIX}* accounts may be touched`);
}

export function fleetFile(target: Target): string {
  return path.join(__dirname, "..", "config", `bots.${target === "prod" ? "prod" : "emulator"}.json`);
}

export function parseFleet(json: unknown): Fleet {
  const raw = json as { bots?: unknown };
  if (!raw || !Array.isArray(raw.bots)) throw new FleetError("fleet file has no bots[]");
  const seen = new Set<string>();
  const bots: BotSpec[] = [];
  for (const b of raw.bots as BotSpec[]) {
    assertBotUid(b?.uid, "fleet uid");
    if (seen.has(b.uid)) throw new FleetError(`duplicate bot ${b.uid}`);
    seen.add(b.uid);
    if (b.role !== "protected" && b.role !== "guardian") throw new FleetError(`${b.uid}: role must be protected or guardian`);
    if ((b as unknown as Record<string, unknown>).phone !== undefined) throw new FleetError(`${b.uid}: bots never have a phone number`);
    for (const p of b.guardianOf ?? []) assertBotUid(p, `${b.uid}.guardianOf`);
    bots.push(b);
  }
  for (const b of bots) {
    for (const p of b.guardianOf ?? []) {
      if (!seen.has(p)) throw new FleetError(`${b.uid} guards ${p}, which is not in the fleet`);
    }
  }
  return { bots };
}

export function loadFleet(target: Target, file = fleetFile(target)): Fleet {
  return parseFleet(JSON.parse(fs.readFileSync(file, "utf8")));
}

export function botSpec(fleet: Fleet, uid: string): BotSpec {
  const b = fleet.bots.find((x) => x.uid === uid);
  if (!b) throw new FleetError(`${uid} is not in the fleet`);
  return b;
}

/** Guardians the fleet links to this person. */
export function guardiansOf(fleet: Fleet, personId: string): string[] {
  return fleet.bots.filter((b) => b.guardianOf?.includes(personId)).map((b) => b.uid);
}

/** "Bot sh-person-1": nobody can mistake it for a person. */
export function displayNameOf(uid: string): string {
  return `Bot ${uid.slice(BOT_UID_PREFIX.length)}`;
}

const COUNTRY: Record<string, string> = {
  Shanghai: "CN", "Hong Kong": "HK", Toronto: "CA", Montreal: "CA", Paris: "FR", Tokyo: "JP", London: "GB",
};
export function countryOf(b: BotSpec): string {
  return COUNTRY[b.city] ?? "US";
}

/** App language → the API's locale (routes/user.ts normalizeLocale: en, zh, zh-Hant, fr, ja). */
export function localeOf(b: BotSpec): string {
  const l = b.language.toLowerCase();
  if (l === "zh-hant" || l === "zh-tw" || l === "zh-hk") return "zh-Hant";
  if (l.startsWith("zh")) return "zh";
  if (l.startsWith("fr")) return "fr";
  if (l.startsWith("ja")) return "ja";
  return "en";
}

/**
 * Fixed coordinates (WGS-84 public landmarks, ±50 m) per city. Bots report only these,
 * so the backend's 4-decimal geocoding cache is hit and Google Geocoding costs nothing
 * after the first day (design §6 J2 step 4, finding F9).
 */
export const FIXED_POINTS: Record<string, Array<LatLng & { name: string }>> = {
  Shanghai: [
    { name: "People's Square", latitude: 31.2304, longitude: 121.4737 },
    { name: "Jing'an Temple", latitude: 31.2236, longitude: 121.4456 },
    { name: "Lujiazui", latitude: 31.2397, longitude: 121.4998 },
    { name: "Xujiahui", latitude: 31.1955, longitude: 121.437 },
    { name: "The Bund", latitude: 31.24, longitude: 121.49 },
    { name: "Zhongshan Park", latitude: 31.2232, longitude: 121.4202 },
  ],
  Toronto: [
    { name: "City Hall", latitude: 43.6534, longitude: -79.3841 },
    { name: "Union Station", latitude: 43.6453, longitude: -79.3806 },
    { name: "CN Tower", latitude: 43.6426, longitude: -79.3871 },
    { name: "Queen's Park", latitude: 43.6629, longitude: -79.3957 },
    { name: "Distillery District", latitude: 43.6503, longitude: -79.3596 },
    { name: "High Park", latitude: 43.6465, longitude: -79.4637 },
  ],
};

/** The fixed point for this run: rotates every 5 minutes through the city's list. */
export function fixedPoint(city: string, nowMs: number, offset = 0): LatLng & { name: string } {
  const list = FIXED_POINTS[city] ?? FIXED_POINTS.Shanghai;
  const slot = Math.floor(nowMs / (5 * 60_000));
  return list[(slot + offset) % list.length];
}
