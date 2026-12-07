import { bigquery } from "./bigqueryClient";
import * as crypto from "crypto";
import { v4 as uuidv4 } from "uuid";
import { isSyntheticUid } from "./synthetic";

const DATASET = "shoudeng";

/** Bot accounts (synthbot-*) never reach BigQuery: analytics and integrity proofs stay real-only. */
const skip = (userId: string) => isSyntheticUid(userId);

/**
 * Compute SHA-256 hash of all fields for tamper-proof integrity.
 */
function computeRowHash(fields: Record<string, unknown>): string {
  const sorted = Object.keys(fields)
    .sort()
    .map((k) => `${k}=${String(fields[k] ?? "")}`)
    .join("|");
  return crypto.createHash("sha256").update(sorted).digest("hex");
}

/**
 * Insert a heartbeat signal into BigQuery.
 */
export async function insertHeartbeat(data: {
  userId: string;
  timestamp: string;
  source: string;
  batteryLevel?: number;
  batteryState?: string;
  latitude?: number;
  longitude?: number;
  accuracy?: number;
}): Promise<void> {
  if (skip(data.userId)) return;
  const row: Record<string, unknown> = {
    id: uuidv4(),
    user_id: data.userId,
    timestamp: data.timestamp,
    source: data.source,
    battery_level: data.batteryLevel ?? null,
    battery_state: data.batteryState ?? null,
    latitude: data.latitude ?? null,
    longitude: data.longitude ?? null,
    accuracy: data.accuracy ?? null,
  };
  row.row_hash = computeRowHash(row);

  await bigquery.dataset(DATASET).table("heartbeat_signals").insert([row]);
}

/** The phone's motion tag (Location.ActivityType in the app; CoreMotion says "automotive"). */
export const LOCATION_ACTIVITY_TYPES = ["stationary", "walking", "running", "cycling", "driving", "unknown"] as const;

/** `activity_type` column value: a known tag, or null — never free text from the client. */
export function locationActivityType(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const tag = value.trim().toLowerCase();
  if (tag === "automotive") return "driving";
  return (LOCATION_ACTIVITY_TYPES as readonly string[]).includes(tag) ? tag : null;
}

/**
 * The live table has no activity_type column yet (deployed before
 * `tools/bigquery/setup.sh` added it): BigQuery rejects the whole row with
 * "no such field: activity_type".
 */
function isMissingActivityColumn(error: unknown): boolean {
  const e = error as { message?: unknown; errors?: unknown };
  let text = typeof e?.message === "string" ? e.message : "";
  try { text += JSON.stringify(e?.errors ?? ""); } catch { /* ignore */ }
  return /no such field/i.test(text) && text.includes("activity_type");
}

export interface LocationReportInput {
  userId: string;
  latitude: number;
  longitude: number;
  accuracy: number;
  altitude?: number;
  speed?: number;
  timestamp: string;
  isInSafeZone?: boolean;
  safeZoneName?: string;
  activityType?: string;
}

function locationRow(data: LocationReportInput): Record<string, unknown> {
  const row: Record<string, unknown> = {
    id: uuidv4(),
    user_id: data.userId,
    timestamp: data.timestamp,
    latitude: data.latitude,
    longitude: data.longitude,
    accuracy: data.accuracy,
    altitude: data.altitude ?? null,
    speed: data.speed ?? null,
    is_in_safe_zone: data.isInSafeZone ?? null,
    safe_zone_name: data.safeZoneName ?? null,
    activity_type: locationActivityType(data.activityType),
  };
  row.row_hash = computeRowHash(row);
  return row;
}

/** The same row for a table that has no activity_type column yet (hash recomputed) */
function withoutActivityColumn(row: Record<string, unknown>): Record<string, unknown> {
  const out = { ...row };
  delete out.activity_type;
  delete out.row_hash;
  out.row_hash = computeRowHash(out);
  return out;
}

const MISSING_ACTIVITY_WARNING =
  "[BigQuery] location_reports has no activity_type column — run tools/bigquery/setup.sh; inserting without it";

/**
 * Insert a location report into BigQuery.
 */
export async function insertLocationReport(data: LocationReportInput): Promise<void> {
  if (skip(data.userId)) return;
  const row = locationRow(data);

  const table = bigquery.dataset(DATASET).table("location_reports");
  try {
    await table.insert([row]);
  } catch (error) {
    // Migration not run yet: keep the position, lose only the tag (docs/ops/BIGQUERY.md)
    if (!isMissingActivityColumn(error)) throw error;
    console.warn(MISSING_ACTIVITY_WARNING);
    await table.insert([withoutActivityColumn(row)]);
  }
}

/**
 * Insert many location reports (an offline-queue batch) in ONE streaming insert.
 * Rows BigQuery rejects are skipped and counted, the rest are stored (as when each
 * report was inserted on its own). Throws only when the whole insert failed
 * (BigQuery unreachable, table missing).
 */
export async function insertLocationReports(reports: LocationReportInput[]): Promise<{ inserted: number; failed: number }> {
  const rows = reports.filter((r) => !skip(r.userId)).map(locationRow);
  const skipped = reports.length - rows.length; // bots: counted as stored, never written
  if (rows.length === 0) return { inserted: skipped, failed: 0 };

  const table = bigquery.dataset(DATASET).table("location_reports");
  /** Rows BigQuery rejected (with the error that said so); throws if the insert failed as a whole */
  const insert = async (batch: Record<string, unknown>[]): Promise<{ failed: number; error: unknown }> => {
    try {
      await table.insert(batch, { skipInvalidRows: true });
      return { failed: 0, error: null };
    } catch (error) {
      const e = error as { name?: string; errors?: unknown[] };
      if (e?.name === "PartialFailureError" && Array.isArray(e.errors)) return { failed: e.errors.length, error };
      if (isMissingActivityColumn(error)) return { failed: batch.length, error };
      throw error;
    }
  };

  let result = await insert(rows);
  if (result.failed > 0 && isMissingActivityColumn(result.error)) {
    // Migration not run yet: keep the positions, lose only the tags (docs/ops/BIGQUERY.md)
    console.warn(MISSING_ACTIVITY_WARNING);
    result = await insert(rows.map(withoutActivityColumn));
  }
  return { inserted: rows.length - result.failed + skipped, failed: result.failed };
}

/**
 * Insert a check-in record into BigQuery.
 */
export async function insertCheckin(data: {
  userId: string;
  timestamp: string;
  latitude?: number;
  longitude?: number;
  note?: string;
}): Promise<void> {
  if (skip(data.userId)) return;
  const row: Record<string, unknown> = {
    id: uuidv4(),
    user_id: data.userId,
    timestamp: data.timestamp,
    latitude: data.latitude ?? null,
    longitude: data.longitude ?? null,
    note: data.note ?? null,
  };
  row.row_hash = computeRowHash(row);

  await bigquery.dataset(DATASET).table("checkins").insert([row]);
}

/**
 * Insert a consent audit record into BigQuery.
 */
export async function insertConsentAudit(data: {
  userId: string;
  consentType: string;
  action: string;
  grantedTo: string;
  detail?: string;
  ipAddress?: string;
  deviceInfo?: string;
}): Promise<void> {
  if (skip(data.userId)) return;
  const row: Record<string, unknown> = {
    id: uuidv4(),
    user_id: data.userId,
    timestamp: new Date().toISOString(),
    consent_type: data.consentType,
    action: data.action,
    granted_to: data.grantedTo,
    detail: data.detail ?? null,
    ip_address: data.ipAddress ?? null,
    device_info: data.deviceInfo ?? null,
  };
  row.row_hash = computeRowHash(row);

  await bigquery.dataset(DATASET).table("consent_audit").insert([row]);
}

/**
 * BigQuery returns TIMESTAMP / DATETIME / DATE columns as wrapper objects
 * (`BigQueryTimestamp { value: "2026-10-30T12:00:00.000Z" }`). Serialising one
 * with `res.json` yields `{"value": ...}` and `String(obj)` yields
 * "[object Object]", so every row read from BigQuery is normalised to ISO-8601
 * strings before it reaches route code.
 */
export function bqTimestampToIso(v: unknown): string | null {
  if (v == null) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === "object" && "value" in (v as Record<string, unknown>)) {
    return bqTimestampToIso((v as { value: unknown }).value);
  }
  if (typeof v === "string" || typeof v === "number") {
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

const TIMESTAMP_COLUMNS = new Set(["timestamp", "created_at", "updated_at"]);

export function normalizeBigQueryRow(
  row: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const isWrapper =
      v != null && typeof v === "object" && !Array.isArray(v) && "value" in (v as object);
    out[k] = TIMESTAMP_COLUMNS.has(k) || isWrapper || v instanceof Date
      ? bqTimestampToIso(v)
      : v;
  }
  return out;
}

/**
 * Caps for a query on a public or hot path (the share link): the job is cancelled
 * after jobTimeoutMs, and refused up front if it would bill more than
 * maximumBytesBilled (a string, as BigQuery takes it).
 */
export interface QueryLimits {
  jobTimeoutMs?: number;
  maximumBytesBilled?: string;
}

/**
 * Query heartbeat signals for a user within a time range.
 */
export async function queryHeartbeats(
  userId: string,
  startTime: string,
  endTime: string,
  limits: QueryLimits = {}
): Promise<Record<string, unknown>[]> {
  const query = `
    SELECT * FROM \`${DATASET}.heartbeat_signals\`
    WHERE user_id = @userId
      AND timestamp BETWEEN @startTime AND @endTime
    ORDER BY timestamp DESC
  `;
  const [rows] = await bigquery.query({
    query,
    params: { userId, startTime, endTime },
    ...limits,
  });
  return rows.map(normalizeBigQueryRow);
}

/**
 * Query location reports for a user within a time range.
 */
export async function queryLocations(
  userId: string,
  startTime: string,
  endTime: string,
  limits: QueryLimits = {}
): Promise<Record<string, unknown>[]> {
  const query = `
    SELECT * FROM \`${DATASET}.location_reports\`
    WHERE user_id = @userId
      AND timestamp BETWEEN @startTime AND @endTime
    ORDER BY timestamp ASC
  `;
  const [rows] = await bigquery.query({
    query,
    params: { userId, startTime, endTime },
    ...limits,
  });
  return rows.map(normalizeBigQueryRow);
}

/**
 * Get the latest heartbeat for a user.
 */
export async function getLatestHeartbeat(
  userId: string
): Promise<Record<string, unknown> | null> {
  // Partition filter: only the last LATEST_HEARTBEAT_LOOKBACK_DAYS days are scanned
  // (an unfiltered query read the whole table on every call)
  const query = `
    SELECT * FROM \`${DATASET}.heartbeat_signals\`
    WHERE user_id = @userId
      AND timestamp >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${LATEST_HEARTBEAT_LOOKBACK_DAYS} DAY)
    ORDER BY timestamp DESC
    LIMIT 1
  `;
  const [rows] = await bigquery.query({ query, params: { userId } });
  return rows.length > 0 ? normalizeBigQueryRow(rows[0]) : null;
}

/** getLatestHeartbeat looks back this far (the guardian dashboard's fallback only) */
export const LATEST_HEARTBEAT_LOOKBACK_DAYS = 30;

/**
 * Merkle root built one leaf at a time, in O(log n) memory. Same tree as building it
 * level by level (pairs left to right, an odd last node paired with itself), so the
 * roots of past proofs still verify.
 */
export class MerkleAccumulator {
  /** pending[k]: root of a complete subtree of 2^k leaves still waiting for its right sibling */
  private pending: (string | undefined)[] = [];
  count = 0;

  private static pair(left: string, right: string): string {
    return crypto.createHash("sha256").update(left + right).digest("hex");
  }

  add(leaf: string): void {
    this.count++;
    let carry = leaf;
    let k = 0;
    while (this.pending[k] !== undefined) {
      carry = MerkleAccumulator.pair(this.pending[k]!, carry);
      this.pending[k] = undefined;
      k++;
    }
    this.pending[k] = carry;
  }

  root(): string {
    if (this.count === 0) return "empty";
    const top = this.pending.length - 1;
    let carry: string | undefined;
    for (let k = 0; k <= top; k++) {
      const node = this.pending[k];
      if (k === top && carry === undefined) return node!;   // the only node left
      if (node !== undefined && carry !== undefined) carry = MerkleAccumulator.pair(node, carry);
      else if (node !== undefined) carry = MerkleAccumulator.pair(node, node);   // odd last node
      else if (carry !== undefined) carry = MerkleAccumulator.pair(carry, carry);
    }
    return carry!;
  }
}

/**
 * Compute Merkle root for integrity proof (daily scheduled job). Rows are streamed
 * and hashed as they arrive (a day of location reports no longer has to fit in
 * memory), from that day's partition only; row_hash breaks timestamp ties so the
 * order, and the root, is reproducible.
 */
export async function computeDailyMerkleRoot(
  table: string,
  date: string
): Promise<{ root: string; count: number }> {
  const query = `
    SELECT row_hash FROM \`${DATASET}.${table}\`
    WHERE timestamp >= TIMESTAMP(@date) AND timestamp < TIMESTAMP_ADD(TIMESTAMP(@date), INTERVAL 1 DAY)
    ORDER BY timestamp ASC, row_hash ASC
  `;
  const acc = new MerkleAccumulator();
  const stream = bigquery.createQueryStream({ query, params: { date } });
  for await (const row of stream as AsyncIterable<Record<string, unknown>>) {
    acc.add(String(row.row_hash));
  }
  return { root: acc.root(), count: acc.count };
}
