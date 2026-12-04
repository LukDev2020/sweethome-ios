/**
 * Typed HTTP client for the routes the journeys use (design §6). Every call returns
 * status, parsed body and latency; nothing throws on an HTTP error, so a journey can
 * assert on 403s and 400s as easily as on 200s.
 *
 * Retries: only where repeating is safe —
 *   - any method, when the server answers 503 with `retryable: true` (BigQuery blips,
 *     telemetry.ts) or 503 on a GET;
 *   - GET / HEAD on a network error or timeout.
 * A POST that failed in transit is never repeated (it may have landed).
 * One 401 → the session refreshes once and the request is repeated.
 *
 * Tokens and API keys never appear in errors or logs (see `redactUrl`).
 */
import type { TripPointJson } from "./replay";

export type Method = "GET" | "POST" | "PUT" | "DELETE" | "HEAD";

export interface ApiResponse<T = any> {
  method: Method;
  path: string;
  status: number; // 0 = no HTTP response (network error / timeout)
  ok: boolean;
  body: T;
  text: string;
  /** Latency of the final attempt (ms) */
  latencyMs: number;
  /** All attempts including backoff (ms) */
  totalMs: number;
  attempts: number;
  error?: string;
}

export interface SessionProvider {
  accessToken(): Promise<string>;
  /** Called once after a 401; true if a fresh token is available. */
  onUnauthorized(): Promise<boolean>;
}

export interface ApiClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  retries?: number;
  backoffMs?: number;
  fetchImpl?: typeof fetch;
  session?: SessionProvider;
  userAgent?: string;
  /** Extra headers on every request */
  headers?: Record<string, string>;
}

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  /** Send the session bearer token (default true when a session is set) */
  auth?: boolean;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** Strip query values that could be secrets (key, token…) from a URL for messages. */
export function redactUrl(u: string): string {
  try {
    const url = new URL(u);
    for (const k of [...url.searchParams.keys()]) {
      if (/key|token|secret|sig|code|password/i.test(k)) url.searchParams.set(k, "REDACTED");
    }
    return url.toString();
  } catch {
    return redactText(u);
  }
}

/** Redact secret-looking query values inside free text (error messages). */
export function redactText(s: string): string {
  return s.replace(/([?&][^=&\s]*(?:key|token|secret|sig|code|password)[^=&\s]*=)[^&\s]*/gi, "$1REDACTED");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ApiClient {
  readonly baseUrl: string;
  private timeoutMs: number;
  private retries: number;
  private backoffMs: number;
  private fetchImpl: typeof fetch;
  session?: SessionProvider;
  private userAgent: string;
  private extraHeaders: Record<string, string>;
  /** Every response, in order (journeys turn these into step lines) */
  readonly log: ApiResponse[] = [];

  constructor(opts: ApiClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.retries = opts.retries ?? 2;
    this.backoffMs = opts.backoffMs ?? 400;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.session = opts.session;
    this.userAgent = opts.userAgent ?? "shoudeng-synthetics/0.1";
    this.extraHeaders = opts.headers ?? {};
  }

  withSession(session: SessionProvider): ApiClient {
    const c = new ApiClient({
      baseUrl: this.baseUrl, timeoutMs: this.timeoutMs, retries: this.retries,
      backoffMs: this.backoffMs, fetchImpl: this.fetchImpl, session,
      userAgent: this.userAgent, headers: this.extraHeaders,
    });
    return c;
  }

  async request<T = any>(method: Method, path: string, opts: RequestOptions = {}): Promise<ApiResponse<T>> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const useAuth = opts.auth ?? !!this.session;
    const started = Date.now();
    let attempts = 0;
    let refreshed = false;
    let last: ApiResponse<T> | null = null;

    for (;;) {
      attempts++;
      const headers: Record<string, string> = {
        Accept: "application/json",
        "User-Agent": this.userAgent,
        ...this.extraHeaders,
        ...(opts.headers ?? {}),
      };
      if (opts.body !== undefined) headers["Content-Type"] = "application/json";
      if (useAuth) {
        if (!this.session) throw new Error(`${method} ${path}: needs a session`);
        headers.Authorization = `Bearer ${await this.session.accessToken()}`;
      }

      const t0 = performance.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? this.timeoutMs);
      let status = 0;
      let text = "";
      let error: string | undefined;
      try {
        const res = await this.fetchImpl(url, {
          method,
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: ctrl.signal,
        });
        status = res.status;
        text = method === "HEAD" ? "" : await res.text();
      } catch (e) {
        error = ctrl.signal.aborted ? `timeout after ${opts.timeoutMs ?? this.timeoutMs} ms` : describeNetworkError(e);
      } finally {
        clearTimeout(timer);
      }
      const latencyMs = Math.round(performance.now() - t0);
      let body: any = undefined;
      if (text) {
        try { body = JSON.parse(text); } catch { body = undefined; }
      }
      last = {
        method, path, status, ok: status >= 200 && status < 300, body: body as T, text,
        latencyMs, totalMs: Date.now() - started, attempts, ...(error ? { error } : {}),
      };

      if (status === 401 && useAuth && !refreshed && this.session) {
        refreshed = true;
        if (await this.session.onUnauthorized()) continue;
      }
      const idempotent = method === "GET" || method === "HEAD";
      const retryable =
        (status === 503 && (idempotent || body?.retryable === true)) ||
        (status === 0 && idempotent);
      if (retryable && attempts <= this.retries) {
        await sleep(this.backoffMs * 2 ** (attempts - 1));
        continue;
      }
      break;
    }
    this.log.push(last!);
    return last!;
  }

  get<T = any>(path: string, opts?: RequestOptions) { return this.request<T>("GET", path, opts); }
  post<T = any>(path: string, body?: unknown, opts?: RequestOptions) { return this.request<T>("POST", path, { ...opts, body: body ?? {} }); }
  put<T = any>(path: string, body?: unknown, opts?: RequestOptions) { return this.request<T>("PUT", path, { ...opts, body: body ?? {} }); }
  delete<T = any>(path: string, opts?: RequestOptions) { return this.request<T>("DELETE", path, opts); }

  // --- Public -------------------------------------------------------------
  health() { return this.get<HealthBody>("/health", { auth: false }); }

  // --- Auth (routes/auth.ts) ----------------------------------------------
  login(idToken: string) { return this.post<SessionBody>("/v1/auth/login", { idToken }, { auth: false }); }
  refresh(refreshToken: string) { return this.post<SessionBody>("/v1/auth/refresh", { refreshToken }, { auth: false }); }

  // --- User ---------------------------------------------------------------
  me() { return this.get<UserMe>("/v1/user/me"); }

  // --- Trips (routes/trip.ts) ---------------------------------------------
  tripStart() { return this.post<{ tripId: string; startTime: string }>("/v1/trip/start", {}); }
  tripPoints(tripId: string, points: TripPointJson[]) {
    return this.post<{ success: boolean; added: number }>(`/v1/trip/${encodeURIComponent(tripId)}/points`, { points });
  }
  tripEnd(tripId: string) {
    return this.post<TripEndBody>(`/v1/trip/${encodeURIComponent(tripId)}/end`, {});
  }
  tripCancel(tripId: string) { return this.post(`/v1/trip/${encodeURIComponent(tripId)}/cancel`, {}); }
  tripGet(tripId: string) { return this.get<TripDetailBody>(`/v1/trip/${encodeURIComponent(tripId)}`); }
  tripList(userId?: string, source?: "auto" | "manual") {
    return this.get<{ trips: TripSummary[] }>("/v1/trip/list", { query: { userId, source } });
  }
  tripExport(tripId: string) { return this.get(`/v1/trip/${encodeURIComponent(tripId)}/export`); }
  tripDelete(tripId: string) { return this.delete(`/v1/trip/${encodeURIComponent(tripId)}`); }

  // --- Telemetry (routes/telemetry.ts) ------------------------------------
  heartbeat(body: Record<string, unknown>) { return this.post("/v1/heartbeat", body); }
  locationReport(body: Record<string, unknown>) { return this.post("/v1/location/report", body); }
  checkin(body: Record<string, unknown>) { return this.post("/v1/checkin", body); }

  locationPause(body: Record<string, unknown>) { return this.post("/v1/location/pause", body); }

  // --- Auth / account (routes/auth.ts, routes/user.ts) ---------------------
  signup(body: Record<string, unknown>) { return this.post<SessionBody>("/v1/auth/signup", body, { auth: false }); }
  /** { phone, apple, alipay }: the only API answer that shows the account's phone */
  authMethods() { return this.get<{ phone: string | null; apple: boolean; alipay: boolean }>("/v1/auth/methods"); }
  updateMe(body: Record<string, unknown>) { return this.put("/v1/user/me", body); }
  deleteAccount() { return this.post("/v1/user/delete", {}); }
  emergencyContacts() { return this.get<unknown[]>("/v1/emergency-contacts"); }

  // --- Links (routes/invite.ts) --------------------------------------------
  inviteCreate(inviterRole: "guardian" | "protected") {
    return this.post<{ inviteId: string; code: string; inviterRole: string }>("/v1/invite/create", { inviterRole });
  }
  inviteAccept(body: { inviteId?: string; code?: string }) { return this.post("/v1/invite/accept", body); }

  // --- Guardian -----------------------------------------------------------
  protectedPersons() { return this.get<PersonStatus[]>("/v1/guardian/protected-persons"); }
  guardianCircle(personId: string) { return this.get<Array<{ id: string }>>("/v1/guardian/circle", { query: { personId } }); }
  guardianSosActive(personId: string) { return this.get<{ active: boolean; sos: SosStatusBody | null }>("/v1/guardian/sos/active", { query: { personId } }); }
  timeline(personId?: string, limit = 20) {
    return this.get<{ entries: TimelineEntry[] }>("/v1/timeline", { query: { personId, limit } });
  }

  // --- Home timer (routes/homeTimer.ts) ------------------------------------
  homeTimerSet(body: Record<string, unknown>) { return this.post("/v1/home-timer", body); }
  homeTimerGet() { return this.get<{ status: string; deadline: string } | null>("/v1/home-timer"); }
  homeTimerDismiss() { return this.post("/v1/home-timer/dismiss", {}); }
  homeTimersAsGuardian() { return this.get<Array<{ userId: string; status: string; deadline: string }>>("/v1/home-timer/guardian"); }

  // --- SOS (routes/sos.ts) -------------------------------------------------
  sosTrigger(body: Record<string, unknown>) { return this.post<{ sosEventId: string; escalationState: string; message?: string }>("/v1/sos/trigger", body); }
  sosActive() { return this.get<{ active: boolean; sos: SosStatusBody | null }>("/v1/sos/active"); }
  sosAcknowledge(sosEventId: string) {
    return this.post<{ success: boolean; acknowledgedBy: string; alreadyAcknowledged: boolean }>("/v1/sos/acknowledge", { sosEventId });
  }
  sosResolve(sosEventId: string, resolution: string) { return this.post("/v1/sos/resolve", { sosEventId, resolution }); }

  // --- Automatic trips (routes/trip.ts, 1.1) -------------------------------
  autoSettings(userId?: string) { return this.get<Record<string, unknown>>("/v1/trip/auto/settings", { query: { userId } }); }
  autoSettingsPut(body: Record<string, unknown>) { return this.put<Record<string, unknown>>("/v1/trip/auto/settings", body); }
  autoRide(body: Record<string, unknown>) { return this.post<{ tripId: string; created: boolean }>("/v1/trip/auto", body); }
  autoDeleteAll() { return this.delete<{ deletedTrips: number; deletedVisits: number }>("/v1/trip/auto/all"); }
  lastExit(userId?: string) { return this.get<{ exit: (ExitSummary & { tripId: string }) | null }>("/v1/trip/last-exit", { query: { userId } }); }
  tripExit(tripId: string, body: Record<string, unknown>) { return this.put(`/v1/trip/${encodeURIComponent(tripId)}/exit`, body); }
  autoRequest(personId: string) { return this.post("/v1/trip/auto/request", { personId }); }

  // --- Nearby (routes/nearby.ts) -------------------------------------------
  nearby(lat: number, lng: number, radiusKm = 30) {
    return this.get<NearbyBody>("/v1/nearby/alerts", { query: { lat, lng, radiusKm }, timeoutMs: 20_000 });
  }

  // --- Crew (routes/crew.ts) -----------------------------------------------
  crew() { return this.get<{ crew: CrewBody | null }>("/v1/crew"); }
  crewCreate(name: string) { return this.post<{ crew: CrewBody }>("/v1/crew", { name }); }
  crewJoin(code: string) { return this.post<{ crew: CrewBody }>("/v1/crew/join", { code }); }
  crewShift(body: Record<string, unknown>) { return this.post("/v1/crew/shift", body); }
  crewShiftOk() { return this.post<{ success: boolean; answered: boolean }>("/v1/crew/shift/ok", {}); }
  crewCaution(body: Record<string, unknown>) { return this.post<{ id: string }>("/v1/crew/caution", body); }

  // --- Synthetic guard (WP1) -----------------------------------------------
  syntheticInbox(since?: string, limit = 200) {
    return this.get<{ userId: string; items: InboxItem[] }>("/v1/synthetic/inbox", { query: { since, limit } });
  }
}

function describeNetworkError(e: unknown): string {
  const err = e as { message?: string; cause?: { code?: string; message?: string } };
  const code = err?.cause?.code;
  const msg = err?.cause?.message || err?.message || String(e);
  return redactText(code ? `${code}: ${msg}` : msg);
}

// --- Response shapes (as the backend sends them) ----------------------------

export interface HealthBody { status: string; service: string; timestamp: string }
export interface SessionBody {
  accessToken: string;
  refreshToken: string;
  userId: string;
  displayName?: string;
  role?: string;
}
export interface UserMe { id: string; displayName?: string; role?: string; phone?: string; [k: string]: unknown }
export interface TripSummary {
  id: string;
  userId: string;
  status: string;
  startTime: string;
  endTime: string | null;
  totalDistanceMeters: number;
  pointCount: number;
  durationSeconds: number;
  primaryTransportMode: string | null;
  source?: string;
  exit?: ExitSummary | null;
}
export interface TripEndBody { tripId: string; totalDistanceMeters: number; pointCount: number; durationSeconds: number }
export interface TripDetailBody {
  trip: TripSummary;
  points: Array<{ latitude: number; longitude: number; accuracy: number; altitude: number | null; speed: number | null; timestamp: string; activityType: string | null }>;
  segments: unknown[];
}

export interface PersonStatus {
  personId: string;
  displayName: string;
  status: string;
  latitude: number | null;
  longitude: number | null;
  locationTimestamp: string | null;
  locationAddress: string | null;
  batteryLevel: number | null;
  lastCheckIn: string | null;
  phone: string | null;
  activeSOS?: SosStatusBody | null;
  [k: string]: unknown;
}
export interface SosStatusBody {
  sosEventId: string;
  protectedPersonId: string;
  latitude: number | null;
  longitude: number | null;
  escalationState: string;
  acknowledgedBy: string | null;
  trail: Array<{ latitude: number; longitude: number; at: string }>;
  [k: string]: unknown;
}
export interface TimelineEntry { id: string; type: string; description: string; detail: string | null; timestamp: string }
export interface ExitSummary {
  latitude: number;
  longitude: number;
  accuracy: number;
  time: string | null;
  precision: string;
  confidence: string;
  parked: boolean;
  placeName: string | null;
  [k: string]: unknown;
}
export interface NearbyBody {
  radiusKm: number;
  updatedAt: string;
  coverage: Record<"disaster" | "traffic" | "crime", { status: "found" | "clear" | "noData"; sources: string[] }>;
  alerts: Array<{ id: string; category: string; kind: string; severity: number; distanceKm: number; source: string }>;
}
export interface CrewMember {
  id: string;
  name: string;
  onShift: boolean;
  latitude: number | null;
  longitude: number | null;
  locationAt: string | null;
  distanceM: number | null;
}
export interface CrewBody {
  id: string;
  name: string;
  inviteCode: string;
  isOwner: boolean;
  members: CrewMember[];
  cautions: Array<{ id: string; latitude: number; longitude: number; note: string; createdAt: string | null }>;
}
export interface InboxItem {
  id: string;
  channel: "push" | "sms" | "voice";
  label: string;
  title: string | null;
  body: string | null;
  data: Record<string, unknown> | null;
  at: string;
}
