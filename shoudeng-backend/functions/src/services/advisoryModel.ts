/**
 * Travel safety advisories (使馆安全提醒): the data model, input validation and
 * localisation. Pure — no Firestore, no push — so the operator script
 * (scripts/add-advisory.js) and future automated sources can use it without
 * loading the backend. Delivery lives in services/advisories.ts.
 *
 * travel_advisories/{id} (server-only; clients read through GET /v1/advisories):
 *   countries   ISO 3166-1 alpha-2 codes, upper case ("TH", "JP")
 *   severity    "info" | "warning" | "critical"
 *   title, body { "zh-Hans", "en" required; "zh-Hant", "fr", "ja" optional }
 *   sourceUrl   the official notice (https), sourceName who issued it
 *   issuedAt, expiresAt  Timestamps; an advisory is shown and pushed only in between
 *   status      "active" | "withdrawn" (withdrawn = never shown or pushed again)
 *   notify      false = shown in the app, never pushed (default true)
 *   source      AdvisorySource id that produced it ("manual" for the operator script)
 *   sourceRef   the source's own id for the notice (de-duplication)
 *   fanout      { status, countriesDone, sentCount, startedAt, finishedAt } (trigger)
 */
import * as crypto from "crypto";

export const ADVISORY_SEVERITIES = ["info", "warning", "critical"] as const;
export type AdvisorySeverity = typeof ADVISORY_SEVERITIES[number];

/** Languages an advisory can carry (the app's .lproj names) */
export const ADVISORY_LANGS = ["zh-Hans", "en", "zh-Hant", "fr", "ja"] as const;
export type AdvisoryLang = typeof ADVISORY_LANGS[number];
export const REQUIRED_ADVISORY_LANGS: AdvisoryLang[] = ["zh-Hans", "en"];

export type LocalizedText = Partial<Record<AdvisoryLang, string>>;

export const ADVISORY_TITLE_MAX = 120;
export const ADVISORY_BODY_MAX = 2000;
/** An advisory runs at most this long; the operator re-issues one that is still current */
export const ADVISORY_MAX_DURATION_MS = 366 * 24 * 60 * 60 * 1000;

/** What an operator (or an automated source) hands in */
export interface AdvisoryInput {
  countries: string[];
  severity: AdvisorySeverity;
  title: LocalizedText;
  body: LocalizedText;
  sourceUrl: string;
  sourceName?: string;
  issuedAt: string | Date;
  expiresAt: string | Date;
  sourceRef?: string;
  notify?: boolean;
}

/** A validated advisory, ready to be written (dates as Date) */
export interface Advisory {
  countries: string[];
  severity: AdvisorySeverity;
  title: LocalizedText;
  body: LocalizedText;
  sourceUrl: string;
  sourceName: string | null;
  issuedAt: Date;
  expiresAt: Date;
  sourceRef: string | null;
  notify: boolean;
}

export type ValidationResult = { ok: true; value: Advisory } | { ok: false; errors: string[] };

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function toDate(v: unknown): Date | null {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v : null;
  if (typeof v !== "string" || !v.trim()) return null;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d : null;
}

function localized(field: string, v: unknown, max: number, errors: string[]): LocalizedText {
  const out: LocalizedText = {};
  if (!isRecord(v)) {
    errors.push(`${field} must be an object keyed by language (${ADVISORY_LANGS.join(", ")})`);
    return out;
  }
  for (const [key, text] of Object.entries(v)) {
    if (!(ADVISORY_LANGS as readonly string[]).includes(key)) {
      errors.push(`${field}.${key}: unknown language (use ${ADVISORY_LANGS.join(", ")})`);
      continue;
    }
    if (typeof text !== "string" || !text.trim()) {
      errors.push(`${field}.${key} must be non-empty text`);
      continue;
    }
    if ([...text.trim()].length > max) errors.push(`${field}.${key} is longer than ${max} characters`);
    out[key as AdvisoryLang] = text.trim();
  }
  for (const lang of REQUIRED_ADVISORY_LANGS) {
    if (!out[lang] && !errors.some((e) => e.startsWith(`${field}.${lang}`))) errors.push(`${field}.${lang} is required`);
  }
  return out;
}

/** Checks an operator's / a source's advisory; never trusts it. */
export function validateAdvisoryInput(raw: unknown, now: Date = new Date()): ValidationResult {
  const errors: string[] = [];
  if (!isRecord(raw)) return { ok: false, errors: ["advisory must be an object"] };

  const countries = Array.isArray(raw.countries)
    ? [...new Set(raw.countries.map((c) => (typeof c === "string" ? c.trim().toUpperCase() : "")))]
    : [];
  if (countries.length === 0) errors.push("countries: at least one ISO 3166-1 alpha-2 code is required");
  if (countries.length > 30) errors.push("countries: at most 30");
  for (const c of countries) if (!/^[A-Z]{2}$/.test(c)) errors.push(`countries: "${c}" is not an ISO 3166-1 alpha-2 code`);

  const severity = raw.severity as AdvisorySeverity;
  if (!ADVISORY_SEVERITIES.includes(severity)) errors.push(`severity must be one of ${ADVISORY_SEVERITIES.join(", ")}`);

  const title = localized("title", raw.title, ADVISORY_TITLE_MAX, errors);
  const body = localized("body", raw.body, ADVISORY_BODY_MAX, errors);

  let sourceUrl = "";
  if (typeof raw.sourceUrl !== "string") errors.push("sourceUrl is required");
  else {
    try {
      const u = new URL(raw.sourceUrl.trim());
      if (u.protocol !== "https:") errors.push("sourceUrl must be https");
      sourceUrl = u.toString();
    } catch {
      errors.push("sourceUrl is not a URL");
    }
  }
  if (raw.sourceName !== undefined && (typeof raw.sourceName !== "string" || raw.sourceName.length > 120)) {
    errors.push("sourceName must be text of at most 120 characters");
  }
  if (raw.sourceRef !== undefined && (typeof raw.sourceRef !== "string" || !raw.sourceRef || raw.sourceRef.length > 200)) {
    errors.push("sourceRef must be text of at most 200 characters");
  }
  if (raw.notify !== undefined && typeof raw.notify !== "boolean") errors.push("notify must be true or false");

  const issuedAt = toDate(raw.issuedAt);
  const expiresAt = toDate(raw.expiresAt);
  if (!issuedAt) errors.push("issuedAt must be an ISO date");
  if (!expiresAt) errors.push("expiresAt must be an ISO date");
  if (issuedAt && issuedAt.getTime() > now.getTime() + 24 * 60 * 60 * 1000) errors.push("issuedAt is in the future");
  if (issuedAt && expiresAt) {
    if (expiresAt.getTime() <= issuedAt.getTime()) errors.push("expiresAt must be after issuedAt");
    if (expiresAt.getTime() - issuedAt.getTime() > ADVISORY_MAX_DURATION_MS) errors.push("expiresAt is more than a year after issuedAt");
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      countries,
      severity,
      title,
      body,
      sourceUrl,
      sourceName: typeof raw.sourceName === "string" && raw.sourceName.trim() ? raw.sourceName.trim() : null,
      issuedAt: issuedAt!,
      expiresAt: expiresAt!,
      sourceRef: typeof raw.sourceRef === "string" ? raw.sourceRef : null,
      notify: raw.notify !== false,
    },
  };
}

/**
 * Document id: the same notice from the same source always gets the same id, so
 * running the script twice (or a fetcher seeing a notice again) never creates a
 * second advisory — and never pushes it twice.
 */
export function advisoryDocId(sourceId: string, a: Pick<Advisory, "sourceRef" | "sourceUrl" | "issuedAt" | "countries">): string {
  const key = a.sourceRef
    ? `${sourceId}|ref|${a.sourceRef}`
    : `${sourceId}|url|${a.sourceUrl}|${a.issuedAt.toISOString()}|${[...a.countries].sort().join(",")}`;
  return `adv_${crypto.createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

/** Backend language (services/locale.ts Lang) or an app language → advisory language */
export function advisoryLang(lang: unknown): AdvisoryLang {
  if (typeof lang !== "string") return "zh-Hans";
  const t = lang.trim().toLowerCase().replace(/_/g, "-");
  if (t.startsWith("zh")) return /hant|^zh-(tw|hk|mo)/.test(t) ? "zh-Hant" : "zh-Hans";
  if (t.startsWith("en")) return "en";
  if (t.startsWith("fr")) return "fr";
  if (t.startsWith("ja")) return "ja";
  return "en";
}

/**
 * Text in the reader's language. Fallbacks: Traditional → Simplified Chinese
 * (closer than English for that reader); every other language → English; then
 * Simplified Chinese; then whatever there is.
 */
export function pickLocalized(text: LocalizedText | Record<string, unknown> | null | undefined, lang: AdvisoryLang): string {
  if (!text) return "";
  const t = text as Record<string, unknown>;
  const order: string[] = [lang, ...(lang === "zh-Hant" ? ["zh-Hans", "en"] : ["en", "zh-Hans"]), ...ADVISORY_LANGS];
  for (const key of order) {
    const v = t[key];
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}

const millisOf = (v: unknown): number | null => {
  if (v instanceof Date) return v.getTime();
  const t = v as { toMillis?: () => number } | null | undefined;
  return typeof t?.toMillis === "function" ? t.toMillis() : null;
};

/** Shown and pushed: not withdrawn, already issued, not yet expired. */
export function isAdvisoryActive(doc: Record<string, unknown> | undefined | null, nowMs: number = Date.now()): boolean {
  if (!doc || doc.status === "withdrawn") return false;
  const issued = millisOf(doc.issuedAt);
  const expires = millisOf(doc.expiresAt);
  if (expires === null || expires <= nowMs) return false;
  // Issued "today" by a clock a little ahead is still shown
  return issued === null || issued <= nowMs + 24 * 60 * 60 * 1000;
}

/** Severity → APNs interruption level (Critical Alerts stay reserved for SOS). */
export function advisoryInterruptionLevel(severity: unknown): "passive" | "active" | "time-sensitive" {
  return severity === "critical" ? "time-sensitive" : severity === "warning" ? "active" : "passive";
}

/** Push body: the advisory's own text, cut to a lock-screen length. */
export function pushBody(text: string, max = 160): string {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length <= max ? chars.join("") : chars.slice(0, max - 1).join("") + "…";
}

export interface AdvisoryView {
  id: string;
  countries: string[];
  severity: string;
  title: string;
  body: string;
  titles: Record<string, string>;
  bodies: Record<string, string>;
  sourceUrl: string;
  sourceName: string | null;
  issuedAt: string | null;
  expiresAt: string | null;
  active: boolean;
}

/** API shape: localised title / body for `lang`, plus every translation */
export function advisoryView(id: string, doc: Record<string, unknown>, lang: AdvisoryLang, nowMs: number = Date.now()): AdvisoryView {
  const iso = (v: unknown) => { const ms = millisOf(v); return ms === null ? null : new Date(ms).toISOString(); };
  const strings = (v: unknown) => Object.fromEntries(Object.entries(isRecord(v) ? v : {})
    .filter(([, s]) => typeof s === "string")) as Record<string, string>;
  return {
    id,
    countries: Array.isArray(doc.countries) ? doc.countries.filter((c): c is string => typeof c === "string") : [],
    severity: typeof doc.severity === "string" ? doc.severity : "info",
    title: pickLocalized(strings(doc.title), lang),
    body: pickLocalized(strings(doc.body), lang),
    titles: strings(doc.title),
    bodies: strings(doc.body),
    sourceUrl: typeof doc.sourceUrl === "string" ? doc.sourceUrl : "",
    sourceName: typeof doc.sourceName === "string" ? doc.sourceName : null,
    issuedAt: iso(doc.issuedAt),
    expiresAt: iso(doc.expiresAt),
    active: isAdvisoryActive(doc, nowMs),
  };
}

const RANK: Record<string, number> = { critical: 0, warning: 1, info: 2 };
/** Most severe first, then newest */
export function compareAdvisories(a: AdvisoryView, b: AdvisoryView): number {
  return (RANK[a.severity] ?? 3) - (RANK[b.severity] ?? 3) || (b.issuedAt ?? "").localeCompare(a.issuedAt ?? "");
}
