import * as admin from "firebase-admin";
import { googleMapsApiKey, reportMissingConfig, GOOGLE_MAPS_API_KEY } from "../config/params";
import { TtlCache, singleFlight } from "./concurrency";

const db = admin.firestore();

// Cache geocoding results to reduce API calls. Key: a ~200 m grid cell (see
// geocodeCellKey), shared by everyone in it: the dashboard shows a street /
// district, which doesn't change within a cell, and Google is asked once per cell
// per CACHE_TTL_DAYS instead of once per ~11 m.
const CACHE_COLLECTION = "geocoding_cache";
const CACHE_TTL_DAYS = 30;
const CACHE_TTL_MS = CACHE_TTL_DAYS * 24 * 60 * 60 * 1000;

/** Grid step in degrees: 0.002° ≈ 222 m of latitude (less longitude away from the equator) */
export const GEOCODE_CELL_DEGREES = 0.002;

/** The ~200 m cell a coordinate falls in (cache document id) */
export function geocodeCellKey(latitude: number, longitude: number): string {
  const snap = (v: number) => (Math.round(v / GEOCODE_CELL_DEGREES) * GEOCODE_CELL_DEGREES).toFixed(3);
  return `c:${snap(latitude)},${snap(longitude)}`;
}

/** Per instance in front of Firestore: a busy cell is read once a day per instance */
const memoryCache = new TtlCache<string | null>(24 * 60 * 60 * 1000, 20_000);
/**
 * A cell Google had no address for (or failed on) is not asked again for this long:
 * otherwise every report and dashboard read in that cell would call Google again.
 * Kept per instance and in the cell's Firestore cache doc (`address: null`).
 */
export const GEOCODE_NULL_TTL_MS = 30 * 60 * 1000;
const missCache = new TtlCache<true>(GEOCODE_NULL_TTL_MS, 20_000);
const inflight = singleFlight<string | null>();
/**
 * Country (ISO 3166-1 alpha-2) of each cell this instance looked up or read from the
 * cache, filled by the same lookup as the address — never a call of its own. The
 * location report reads it right after reverseGeocode() to keep
 * user_telemetry.currentCountry (travel advisories, services/advisories.ts).
 */
const countryCache = new TtlCache<string>(24 * 60 * 60 * 1000, 20_000);

/** Tests only */
export function __clearGeocodeMemoryCache(): void {
  memoryCache.clear();
  missCache.clear();
  countryCache.clear();
}

/**
 * Country of the ~200 m cell around a point, if the last reverseGeocode() of that
 * cell on this instance found one (null: unknown — no lookup, no answer, or a cache
 * entry from before countries were stored).
 */
export function countryCodeAt(latitude: number, longitude: number): string | null {
  return countryCache.get(geocodeCellKey(latitude, longitude)) ?? null;
}

/** The result's country component, upper-case alpha-2 */
export function countryOfResult(result: { address_components?: Array<{ short_name?: string; types?: string[] }> }): string | null {
  const c = result.address_components?.find((comp) => comp.types?.includes("country"))?.short_name;
  return typeof c === "string" && /^[A-Za-z]{2}$/.test(c) ? c.toUpperCase() : null;
}

/**
 * Reverse geocode coordinates to a human-readable address.
 * Uses Google Maps Geocoding API with caching.
 */
export async function reverseGeocode(
  latitude: number,
  longitude: number
): Promise<string | null> {
  const apiKey = googleMapsApiKey();
  if (!apiKey) {
    reportMissingConfig("Reverse geocoding", [GOOGLE_MAPS_API_KEY.name], "Addresses are left out; coordinates still work.");
    return null;
  }

  const cacheKey = geocodeCellKey(latitude, longitude);
  const remembered = memoryCache.get(cacheKey);
  if (remembered) return remembered;
  if (missCache.get(cacheKey)) return null;
  // Concurrent lookups of one cell on this instance share a single read / API call
  return inflight(cacheKey, () => lookUp(apiKey, cacheKey, latitude, longitude));
}

async function lookUp(apiKey: string, cacheKey: string, latitude: number, longitude: number): Promise<string | null> {
  // Check cache first
  const cached = await db.collection(CACHE_COLLECTION).doc(cacheKey).get();
  /** A cached address to ask again for: written before countries were stored, or in the old format */
  let addressWithoutCountry: string | null = null;
  let cachedCountry: string | null = null;
  if (cached.exists) {
    const data = cached.data()!;
    const age = Date.now() - data.cachedAt.toDate().getTime();
    if (age < CACHE_TTL_MS && typeof data.address === "string") {
      // No countryCode field at all = written before countries were stored: asked
      // again ONCE so the cell learns its country (travel advisories), then the field
      // is there (a code, or null when Google gives none). One Google call per such
      // cell, at most once per CACHE_TTL_DAYS.
      // Cells outside the Chinese-speaking regions cached before ADDRESS_FORMAT were
      // run together in Chinese order ("TorontoOld TorontoCynthia Pass"): asked again
      // once, keeping the old address if that fails.
      const formatCurrent = data.addressFormat === ADDRESS_FORMAT || data.countryCode === null ||
        CHINESE_REGIONS.has(String(data.countryCode));
      if (data.countryCode !== undefined && formatCurrent) {
        memoryCache.set(cacheKey, data.address);
        if (typeof data.countryCode === "string") countryCache.set(cacheKey, data.countryCode);
        return data.address;
      }
      addressWithoutCountry = data.address;
      cachedCountry = typeof data.countryCode === "string" ? data.countryCode : null;
    }
    // A recent miss in this cell (any instance): not asked again yet
    if (data.address === null && age < GEOCODE_NULL_TTL_MS) {
      missCache.set(cacheKey, true);
      return null;
    }
  }

  const miss = async (): Promise<string | null> => {
    if (addressWithoutCountry !== null) {
      // Keep the address we have, and do not ask again until the cell expires
      memoryCache.set(cacheKey, addressWithoutCountry);
      if (cachedCountry) countryCache.set(cacheKey, cachedCountry);
      await db.collection(CACHE_COLLECTION).doc(cacheKey)
        .set({ countryCode: cachedCountry, addressFormat: ADDRESS_FORMAT }, { merge: true })
        .catch((err) => console.warn("[Geocoding] country miss not cached:", (err as Error).message));
      return addressWithoutCountry;
    }
    missCache.set(cacheKey, true);
    await db.collection(CACHE_COLLECTION).doc(cacheKey)
      .set({ address: null, cachedAt: admin.firestore.Timestamp.now() })
      .catch((err) => console.warn("[Geocoding] miss not cached:", (err as Error).message));
    return null;
  };

  try {
    const ask = async (language: string) => {
      const url =
        `https://maps.googleapis.com/maps/api/geocode/json` +
        `?latlng=${latitude},${longitude}` +
        `&language=${language}` +
        `&result_type=street_address|sublocality|locality` +
        `&key=${apiKey}`;
      // A slow geocoder must not hold up the guardian dashboard
      const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
      const data = await response.json();
      if (data.status !== "OK" || !data.results || data.results.length === 0) {
        console.warn(`[Geocoding] No results for ${cacheKey} (${language}): ${data.status}`);
        return null;
      }
      return data.results[0] as GeocodeResult;
    };

    // Chinese first (most cells); elsewhere asked again in the place's own language,
    // once per cell: Google has no Chinese names for most streets abroad.
    let result = await ask("zh-CN");
    if (!result) return miss();
    const countryCode = countryOfResult(result);
    const local = countryCode ? languageForCountry(countryCode) : "zh-CN";
    if (local !== "zh-CN") result = (await ask(local)) ?? result;
    const address = formatAddress(result, countryCode);

    // Cache the result
    await db
      .collection(CACHE_COLLECTION)
      .doc(cacheKey)
      .set({
        address,
        fullResult: result.formatted_address,
        countryCode,
        addressFormat: ADDRESS_FORMAT,
        latitude,
        longitude,
        cachedAt: admin.firestore.Timestamp.now(),
      });
    memoryCache.set(cacheKey, address);
    if (countryCode) countryCache.set(cacheKey, countryCode);

    return address;
  } catch (error) {
    console.error("[Geocoding] API call failed:", error);
    return miss();
  }
}

interface GeocodeResult {
  address_components: Array<{ long_name: string; short_name?: string; types: string[] }>;
  formatted_address: string;
}

/** Bumped when formatAddress changes; older cells outside CHINESE_REGIONS are asked again. */
export const ADDRESS_FORMAT = 2;
/** Addresses read biggest-first with no spaces ("北京市朝阳区建国路"), asked in Chinese. */
const CHINESE_REGIONS = new Set(["CN", "HK", "MO", "TW"]);

/** The language a cell's address is asked in: Chinese, Japanese, Korean, else English. */
export function languageForCountry(countryCode: string): string {
  if (CHINESE_REGIONS.has(countryCode)) return "zh-CN";
  if (countryCode === "JP") return "ja";
  if (countryCode === "KR") return "ko";
  return "en";
}

/**
 * A concise address from a Google result, in the place's own order:
 *  - China, Hong Kong, Macau, Taiwan, Japan: biggest first, run together ("北京市朝阳区建国路");
 *  - Korea: biggest first, with spaces;
 *  - elsewhere: smallest first, comma-separated ("Cynthia Pass, Old Toronto, Toronto").
 * Before 2026-12-10 every place got the Chinese form ("TorontoOld TorontoCynthia Pass").
 */
export function formatAddress(result: GeocodeResult, countryCode: string | null): string {
  let city = "";
  let district = "";
  let street = "";
  let sublocality = "";

  for (const comp of result.address_components) {
    if (comp.types.includes("locality")) {
      city = comp.long_name;
    } else if (comp.types.includes("sublocality_level_1") || comp.types.includes("sublocality")) {
      district = comp.long_name;
    } else if (comp.types.includes("route")) {
      street = comp.long_name;
    } else if (comp.types.includes("neighborhood")) {
      sublocality = comp.long_name;
    }
  }

  // Biggest first, without repeats ("Toronto, Toronto")
  const parts = [city, district, sublocality, street].filter((p, i, all) => p && all.indexOf(p) === i);
  if (parts.length === 0) return result.formatted_address;
  if (countryCode === null || CHINESE_REGIONS.has(countryCode) || countryCode === "JP") return parts.join("");
  if (countryCode === "KR") return parts.join(" ");
  return parts.reverse().join(", ");
}

/**
 * Batch reverse geocode for evidence bundle generation.
 * Only geocodes unique locations to minimize API calls.
 */
export async function batchReverseGeocode(
  locations: Array<{ latitude: number; longitude: number }>
): Promise<Map<string, string>> {
  const results = new Map<string, string>();

  // Deduplicate by rounded coordinates
  const unique = new Map<string, { lat: number; lng: number }>();
  for (const loc of locations) {
    const key = `${loc.latitude.toFixed(4)},${loc.longitude.toFixed(4)}`;
    if (!unique.has(key)) {
      unique.set(key, { lat: loc.latitude, lng: loc.longitude });
    }
  }

  // Geocode each unique location (with rate limiting)
  for (const [key, coords] of unique) {
    const address = await reverseGeocode(coords.lat, coords.lng);
    if (address) {
      results.set(key, address);
    }
    // Google Maps rate limit: 50 QPS, add small delay for safety
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  return results;
}
