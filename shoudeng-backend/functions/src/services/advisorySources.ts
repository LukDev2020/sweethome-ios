/**
 * Where travel advisories come from, and writing them to travel_advisories.
 *
 * Today there is one source: an operator's JSON file (ManualFileSource, run by
 * scripts/add-advisory.js). An automated fetcher (an embassy / MFA page, a
 * government travel-advice feed) implements the same AdvisorySource interface and
 * goes through the same ingestAdvisories(): same validation, same de-duplication
 * (advisoryDocId), same fan-out trigger. Do not add one before the source's terms /
 * licence are confirmed (docs/ops/ADVISORIES.md).
 */
import * as fs from "fs";
import { Advisory, advisoryDocId, validateAdvisoryInput } from "./advisoryModel";

export interface AdvisorySource {
  /** Stable id, part of every advisory's document id ("manual", "fcdo", "mfa-cs", …) */
  readonly id: string;
  /**
   * Advisories as the source has them now (raw, validated by ingestAdvisories).
   * `since`: the last successful run, for sources that can filter by date.
   */
  fetch(since?: Date): Promise<unknown[]>;
}

/** An operator's JSON file: one advisory object, an array, or { advisories: [...] } */
export class ManualFileSource implements AdvisorySource {
  readonly id = "manual";
  constructor(private readonly path: string) {}
  async fetch(): Promise<unknown[]> {
    const parsed = JSON.parse(fs.readFileSync(this.path, "utf8")) as unknown;
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { advisories?: unknown }).advisories)) {
      return (parsed as { advisories: unknown[] }).advisories;
    }
    return [parsed];
  }
}

export interface IngestItem {
  index: number;
  id: string | null;
  outcome: "invalid" | "would-create" | "created" | "exists";
  errors?: string[];
  advisory?: Advisory;
}

/** Minimal Firestore surface (firebase-admin's Firestore satisfies it) */
interface AdvisoryStore {
  collection(name: string): { doc(id: string): { get(): Promise<{ exists: boolean }>; create(data: Record<string, unknown>): Promise<unknown> } };
}

export interface IngestOptions {
  /** false (default) = dry run: validate and report, write nothing */
  apply?: boolean;
  /** Who ran it (stored as createdBy) */
  createdBy?: string;
  now?: Date;
  /** Converts a Date for storage (admin.firestore.Timestamp.fromDate) */
  toTimestamp: (d: Date) => unknown;
}

/**
 * Validate every advisory of a source and, with apply, create the ones that are not
 * there yet. An existing id is never overwritten: a correction is a new notice
 * (new sourceRef / issuedAt), a withdrawal is status "withdrawn" set by hand.
 * Nothing is written when any item is invalid.
 */
export async function ingestAdvisories(source: AdvisorySource, db: AdvisoryStore, opts: IngestOptions): Promise<IngestItem[]> {
  const now = opts.now ?? new Date();
  const raw = await source.fetch();
  const items: IngestItem[] = raw.map((r, index) => {
    const v = validateAdvisoryInput(r, now);
    return v.ok
      ? { index, id: advisoryDocId(source.id, v.value), outcome: "would-create" as const, advisory: v.value }
      : { index, id: null, outcome: "invalid" as const, errors: v.errors };
  });
  if (items.some((i) => i.outcome === "invalid")) return items;

  for (const item of items) {
    const ref = db.collection("travel_advisories").doc(item.id!);
    if ((await ref.get()).exists) {
      item.outcome = "exists";
      continue;
    }
    if (!opts.apply) continue;
    const a = item.advisory!;
    try {
      await ref.create({
        countries: a.countries,
        severity: a.severity,
        title: a.title,
        body: a.body,
        sourceUrl: a.sourceUrl,
        sourceName: a.sourceName,
        sourceRef: a.sourceRef,
        notify: a.notify,
        issuedAt: opts.toTimestamp(a.issuedAt),
        expiresAt: opts.toTimestamp(a.expiresAt),
        status: "active",
        source: source.id,
        createdBy: opts.createdBy ?? null,
        createdAt: opts.toTimestamp(now),
        fanout: { status: "pending" },
      });
      item.outcome = "created";
    } catch (error) {
      // Created by someone else between get() and create()
      if ((error as { code?: number }).code === 6) item.outcome = "exists";
      else throw error;
    }
  }
  return items;
}
