import { syntheticTag } from "./synthetic";

/**
 * One timeline_entries document. Every writer goes through this so each entry
 * carries the same fields:
 *  - `synthetic: true` when it is about a bot account (services/synthetic.ts); a real
 *    user's entry is unchanged;
 *  - `detail` (null when absent);
 *  - `params`: structured values the app words in the reader's language (the
 *    `description` stays as the fallback for older apps, in one fixed language).
 *    String values only (GET /v1/timeline passes them through as-is).
 */
export interface TimelineEntryFields {
  userId: string;
  type: string;
  timestamp: unknown;
  description: string;
  detail?: string | null;
  params?: Record<string, string | null | undefined>;
  [extra: string]: unknown;
}

export function timelineEntry(fields: TimelineEntryFields): Record<string, unknown> {
  const { params, ...rest } = fields;
  const clean = cleanParams(params);
  return {
    ...rest,
    detail: fields.detail ?? null,
    ...(clean ? { params: clean } : {}),
    ...syntheticTag(fields.userId),
  };
}

/** Only short string values; null/undefined dropped; nothing left → undefined */
export function cleanParams(params: unknown): Record<string, string> | undefined {
  if (!params || typeof params !== "object" || Array.isArray(params)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
    if (typeof v === "string") out[k.slice(0, 40)] = v.slice(0, 200);
    else if (typeof v === "number" && Number.isFinite(v)) out[k.slice(0, 40)] = String(v);
  }
  return Object.keys(out).length ? out : undefined;
}
