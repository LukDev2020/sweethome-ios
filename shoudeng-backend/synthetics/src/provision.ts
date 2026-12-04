/**
 * WP9: create (and remove) the bot fleet of design §4 through the public API — the
 * same calls the app makes. No admin access, no Firestore writes from here.
 *
 *   synth provision                 dry run: prints the exact plan, sends nothing
 *   synth provision --apply         does it; idempotent (a second run changes nothing)
 *   synth deprovision [--apply]     deletes every bot account (POST /v1/user/delete)
 *
 * Safety:
 *  - only uids starting with "synthbot-" are ever touched (fleet loader + every call);
 *  - bots get no phone number (custom-token sign-in has none) and no emergency contacts;
 *  - links only between bots (and the backend refuses anything else since WP1);
 *  - the WP1 guard must be live. An unauthenticated probe cannot tell (every unknown
 *    /v1 path answers 401: the SOS router is mounted on /v1 behind the auth middleware),
 *    so right after the FIRST account, GET /v1/synthetic/inbox with that bot's session
 *    must answer 200 (Express 404 = WP1 not deployed). If not, the run stops with only
 *    that one account made (no phone, no links, nothing that can alert anyone).
 */
import { ApiClient } from "./api";
import { AuthDeps, BotSession, obtainIdToken } from "./auth";
import { assertBotUid, BotSpec, countryOf, displayNameOf, Fleet, localeOf } from "./fleet";
import type { RunnerEnv } from "./env";
import { SignedIn, withAuthLimit } from "./pool";
import { Clock, realClock } from "./replay";

/** DataTransferConsent.version in the app (LegalView.swift): the consent shown at sign-up */
export const CONSENT_VERSION = "2026-10-31";
export const AUTO_TRIPS_CONSENT = "synth";

export interface PlanStep {
  id: string;
  uid: string;
  what: string;
  calls: string[];
}

export type Action = "created" | "updated" | "skipped" | "verified" | "deleted" | "absent" | "failed" | "refused";

export interface Outcome {
  provision: true;
  step: string;
  uid: string;
  action: Action;
  detail?: string;
}

export interface ProvisionDeps {
  env: RunnerEnv;
  api: ApiClient;
  authDeps?: AuthDeps;
  clock?: Clock;
  /** One JSON line per outcome */
  emit?: (o: Outcome) => void;
}

// ---------------------------------------------------------------------------
// Plans (no network)
// ---------------------------------------------------------------------------

function profileOf(b: BotSpec) {
  return { displayName: displayNameOf(b.uid), role: b.role, cityName: b.city, timeZone: b.tz, countryCode: countryOf(b), locale: localeOf(b) };
}

function crews(fleet: Fleet): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const b of fleet.bots) if (b.crew) m.set(b.crew, [...(m.get(b.crew) ?? []), b.uid]);
  return m;
}

export function planProvision(fleet: Fleet, env: RunnerEnv): PlanStep[] {
  const b = env.apiBase;
  const steps: PlanStep[] = [{
    id: "reachable", uid: "-", what: "the API answers",
    calls: [`GET ${b}/health → 200`],
  }];
  fleet.bots.forEach((bot, i) => {
    assertBotUid(bot.uid);
    const p = profileOf(bot);
    steps.push({
      id: "account", uid: bot.uid, what: `account "${p.displayName}" (${bot.role}, ${bot.city}), no phone, no email`,
      calls: [
        "custom token for the uid → Identity Toolkit accounts:signInWithCustomToken → Firebase ID token (creates the Firebase Auth record on first use)",
        `POST ${b}/v1/auth/login {idToken} → 200: exists, skip`,
        `  404 → POST ${b}/v1/auth/signup ${JSON.stringify({ idToken: "<idToken>", displayName: p.displayName, role: bot.role, countryCode: p.countryCode, dataTransferConsent: CONSENT_VERSION })}`,
        ...(i === 0 ? [`GET ${b}/v1/synthetic/inbox with this bot's session → 200 (else stop: only this one account exists)`] : []),
      ],
    });
    steps.push({
      id: "profile", uid: bot.uid, what: "profile: city, time zone, country, language",
      calls: [
        `GET ${b}/v1/user/me → equal displayName/role/cityName/timeZone/countryCode: skip`,
        `  else PUT ${b}/v1/user/me ${JSON.stringify({ displayName: p.displayName, role: p.role, cityName: p.cityName, timeZone: p.timeZone, countryCode: p.countryCode, locale: p.locale })}`,
      ],
    });
  });
  for (const g of fleet.bots) {
    for (const person of g.guardianOf ?? []) {
      steps.push({
        id: "link", uid: `${g.uid} → ${person}`, what: `${g.uid} looks after ${person}`,
        calls: [
          `guardian GET ${b}/v1/guardian/protected-persons → lists ${person}: skip`,
          `  else guardian POST ${b}/v1/invite/create {"inviterRole":"guardian"} → {inviteId}; person POST ${b}/v1/invite/accept {"inviteId":"<inviteId>"}`,
        ],
      });
    }
  }
  for (const bot of fleet.bots.filter((x) => x.autoTrips)) {
    const want = { enabled: bot.autoTrips!.enabled, shareWithGuardians: bot.autoTrips!.shareWithGuardians, recordPlaces: false, consentVersion: AUTO_TRIPS_CONSENT };
    steps.push({
      id: "auto_trips", uid: bot.uid, what: "automatic trips on and shared with the guardian, places not recorded",
      calls: [`GET ${b}/v1/trip/auto/settings → equal: skip`, `  else PUT ${b}/v1/trip/auto/settings ${JSON.stringify(want)}`],
    });
  }
  for (const [name, members] of crews(fleet)) {
    steps.push({
      id: "crew", uid: members[0], what: `crew "${name}" (owner)`,
      calls: [`GET ${b}/v1/crew → crew named "${name}": skip; null → POST ${b}/v1/crew {"name":"${name}"}; another crew → fail (never leaves one)`],
    });
    for (const m of members.slice(1)) {
      steps.push({
        id: "crew", uid: m, what: `joins "${name}"`,
        calls: [`GET ${b}/v1/crew → same crew: skip; null → POST ${b}/v1/crew/join {"code":"<owner's inviteCode>"}; another crew → fail`],
      });
    }
  }
  for (const bot of fleet.bots) {
    steps.push({ id: "verify", uid: bot.uid, what: "no phone on the account", calls: [`GET ${b}/v1/auth/methods → phone null`] });
  }
  return steps;
}

export function planDeprovision(fleet: Fleet, env: RunnerEnv): PlanStep[] {
  return [...fleet.bots].reverse().map((bot) => {
    assertBotUid(bot.uid);
    return {
      id: "delete", uid: bot.uid, what: "delete the account and its data (trips, links, crew membership, SOS events, timeline…)",
      calls: [
        `POST ${env.apiBase}/v1/auth/login → 404: already gone (signInWithCustomToken may leave an empty Firebase Auth record)`,
        `  200 → POST ${env.apiBase}/v1/user/delete → 200 (eraseAccount; Firebase Auth record deleted too)`,
      ],
    };
  });
}

export function renderPlan(title: string, steps: PlanStep[]): string {
  const lines = [title];
  steps.forEach((s, i) => {
    lines.push(`${String(i + 1).padStart(3)}. [${s.id}] ${s.uid}: ${s.what}`);
    for (const c of s.calls) lines.push(`       ${c}`);
  });
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

class Stop extends Error {}

export async function applyProvision(fleet: Fleet, d: ProvisionDeps): Promise<{ ok: boolean; outcomes: Outcome[] }> {
  const clock = d.clock ?? realClock;
  const outcomes: Outcome[] = [];
  const note = (step: string, uid: string, action: Action, detail?: string) => {
    const o: Outcome = { provision: true, step, uid, action, ...(detail ? { detail } : {}) };
    outcomes.push(o);
    d.emit?.(o);
    return o;
  };
  const sessions = new Map<string, SignedIn>();
  const s = (uid: string) => {
    const x = sessions.get(uid);
    if (!x) throw new Stop(`${uid} has no session (its account step failed)`);
    return x;
  };

  try {
    // 0 the API answers
    const health = await d.api.health();
    if (health.status !== 200) {
      note("reachable", "-", "refused", `GET /health answered ${health.status}. Nothing was created.`);
      return { ok: false, outcomes };
    }
    note("reachable", "-", "verified", "GET /health → 200");

    // 1 + 2 accounts and profiles
    for (const [i, bot] of fleet.bots.entries()) {
      assertBotUid(bot.uid);
      const { signedIn, created } = await account(bot, d, clock);
      sessions.set(bot.uid, signedIn);
      note("account", bot.uid, created ? "created" : "skipped");
      if (i === 0) {
        const inbox = await signedIn.client.syntheticInbox(undefined, 1);
        if (inbox.status !== 200) {
          note("guard", bot.uid, "refused", `GET /v1/synthetic/inbox as ${bot.uid} answered ${inbox.status}: WP1 is not live for bots. Stopped; only ${bot.uid} exists (no phone, no links).`);
          return { ok: false, outcomes };
        }
        note("guard", bot.uid, "verified", "the bot's inbox answers 200: pushes go to the sink, SMS / calls are never placed");
      }
      await profile(bot, signedIn, created, note);
    }

    // 3 links
    for (const g of fleet.bots) {
      for (const person of g.guardianOf ?? []) {
        assertBotUid(person);
        const label = `${g.uid} → ${person}`;
        const list = await s(g.uid).client.protectedPersons();
        if (list.status !== 200) {
          note("link", label, "failed", `protected-persons HTTP ${list.status}`);
          continue;
        }
        if (list.body.some((p) => p.personId === person)) {
          note("link", label, "skipped");
          continue;
        }
        const inv = await s(g.uid).client.inviteCreate("guardian");
        if (inv.status !== 201 || !inv.body?.inviteId) {
          note("link", label, "failed", `invite/create HTTP ${inv.status}`);
          continue;
        }
        const acc = await s(person).client.inviteAccept({ inviteId: inv.body.inviteId });
        const code = (acc.body as { code?: string } | undefined)?.code;
        note("link", label, acc.status === 200 ? "created" : "failed", acc.status === 200 ? undefined : `invite/accept HTTP ${acc.status}${code ? ` ${code}` : ""}`);
      }
    }

    // 4 automatic trips
    for (const bot of fleet.bots.filter((x) => x.autoTrips)) {
      const want = { enabled: bot.autoTrips!.enabled, shareWithGuardians: bot.autoTrips!.shareWithGuardians, recordPlaces: false };
      const cur = await s(bot.uid).client.autoSettings();
      const same = cur.status === 200 && Object.entries(want).every(([k, v]) => cur.body?.[k] === v);
      if (same) {
        note("auto_trips", bot.uid, "skipped");
        continue;
      }
      const put = await s(bot.uid).client.autoSettingsPut({ ...want, consentVersion: AUTO_TRIPS_CONSENT });
      note("auto_trips", bot.uid, put.status === 200 ? "updated" : "failed", put.status === 200 ? undefined : `HTTP ${put.status}`);
    }

    // 5 crews
    for (const [name, members] of crews(fleet)) {
      const owner = s(members[0]);
      let view = await owner.client.crew();
      if (view.status === 200 && !view.body.crew) {
        const made = await owner.client.crewCreate(name);
        note("crew", members[0], made.status === 201 ? "created" : "failed", made.status === 201 ? name : `HTTP ${made.status}`);
        view = await owner.client.crew();
      } else if (view.body?.crew?.name === name) {
        note("crew", members[0], "skipped", name);
      } else {
        note("crew", members[0], "failed", view.body?.crew ? `already in crew "${view.body.crew.name}" (not leaving it)` : `HTTP ${view.status}`);
        continue;
      }
      const crew = view.body?.crew;
      if (!crew) continue;
      for (const m of members.slice(1)) {
        const mine = await s(m).client.crew();
        if (mine.body?.crew?.id === crew.id) {
          note("crew", m, "skipped", name);
        } else if (mine.status === 200 && !mine.body.crew) {
          const j = await s(m).client.crewJoin(crew.inviteCode);
          note("crew", m, j.status === 200 ? "created" : "failed", j.status === 200 ? `joined ${name}` : `HTTP ${j.status}`);
        } else {
          note("crew", m, "failed", mine.body?.crew ? `already in crew "${mine.body.crew.name}" (not leaving it)` : `HTTP ${mine.status}`);
        }
      }
    }

    // 6 no phones anywhere
    for (const bot of fleet.bots) {
      const m = await s(bot.uid).client.authMethods();
      const ok = m.status === 200 && m.body?.phone === null;
      note("verify", bot.uid, ok ? "verified" : "failed", ok ? "no phone" : `auth/methods HTTP ${m.status} phone ${m.body?.phone ? "SET" : "?"}`);
    }
  } catch (e) {
    note("error", "-", "failed", (e as Error).message);
  }
  return { ok: !outcomes.some((o) => o.action === "failed" || o.action === "refused"), outcomes };
}

/** Sign in, or sign up first (login 404). Waits out the auth limiter (5 / min / IP). */
async function account(bot: BotSpec, d: ProvisionDeps, clock: Clock): Promise<{ signedIn: SignedIn; created: boolean }> {
  const idt = await obtainIdToken(bot.uid, d.env, d.authDeps);
  const limited = (o: { value?: { status: number } }) => o.value?.status === 429;
  const session = new BotSession(bot.uid, d.api);
  const login = (await withAuthLimit(clock, () => d.api.login(idt.idToken), limited)).value;
  if (login.status === 200 && login.body?.accessToken) {
    session.accept(login.body);
    return { signedIn: { uid: bot.uid, session, client: d.api.withSession(session), waitedMs: 0 }, created: false };
  }
  if (login.status !== 404) throw new Stop(`${bot.uid}: /v1/auth/login HTTP ${login.status}`);
  const p = profileOf(bot);
  const up = (await withAuthLimit(clock, () => d.api.signup({
    idToken: idt.idToken, displayName: p.displayName, role: bot.role, countryCode: p.countryCode, dataTransferConsent: CONSENT_VERSION,
  }), limited)).value;
  if (up.status !== 201 || !up.body?.accessToken) throw new Stop(`${bot.uid}: /v1/auth/signup HTTP ${up.status}`);
  if (up.body.userId !== bot.uid) throw new Stop(`${bot.uid}: signup made user ${up.body.userId}`);
  session.accept(up.body);
  return { signedIn: { uid: bot.uid, session, client: d.api.withSession(session), waitedMs: 0 }, created: true };
}

async function profile(bot: BotSpec, s: SignedIn, created: boolean, note: (step: string, uid: string, a: Action, detail?: string) => Outcome) {
  const want = profileOf(bot);
  const me = await s.client.me();
  if (me.status !== 200) {
    note("profile", bot.uid, "failed", `GET /v1/user/me HTTP ${me.status}`);
    return;
  }
  const keys = ["displayName", "role", "cityName", "timeZone", "countryCode"] as const;
  const same = keys.every((k) => me.body[k] === want[k]);
  if (same && !created) {
    note("profile", bot.uid, "skipped");
    return;
  }
  const put = await s.client.updateMe(want);
  note("profile", bot.uid, put.status === 200 ? (created ? "created" : "updated") : "failed", put.status === 200 ? undefined : `PUT /v1/user/me HTTP ${put.status}`);
}

export async function applyDeprovision(fleet: Fleet, d: ProvisionDeps): Promise<{ ok: boolean; outcomes: Outcome[] }> {
  const clock = d.clock ?? realClock;
  const outcomes: Outcome[] = [];
  const note = (step: string, uid: string, action: Action, detail?: string) => {
    const o: Outcome = { provision: true, step, uid, action, ...(detail ? { detail } : {}) };
    outcomes.push(o);
    d.emit?.(o);
  };
  for (const bot of [...fleet.bots].reverse()) {
    try {
      assertBotUid(bot.uid);
      const idt = await obtainIdToken(bot.uid, d.env, d.authDeps);
      const login = (await withAuthLimit(clock, () => d.api.login(idt.idToken), (o) => o.value?.status === 429)).value;
      if (login.status === 404) {
        note("delete", bot.uid, "absent");
        continue;
      }
      if (login.status !== 200 || !login.body?.accessToken) {
        note("delete", bot.uid, "failed", `/v1/auth/login HTTP ${login.status}`);
        continue;
      }
      if (login.body.userId !== bot.uid) {
        note("delete", bot.uid, "refused", `login returned ${login.body.userId}`);
        continue;
      }
      const session = new BotSession(bot.uid, d.api);
      session.accept(login.body);
      const del = await d.api.withSession(session).deleteAccount();
      note("delete", bot.uid, del.status === 200 ? "deleted" : "failed", del.status === 200 ? undefined : `/v1/user/delete HTTP ${del.status}`);
    } catch (e) {
      note("delete", bot.uid, "failed", (e as Error).message);
    }
  }
  return { ok: !outcomes.some((o) => o.action === "failed" || o.action === "refused"), outcomes };
}

export function renderOutcomes(outcomes: Outcome[]): string {
  const counts = new Map<string, number>();
  for (const o of outcomes) counts.set(o.action, (counts.get(o.action) ?? 0) + 1);
  const lines = outcomes.map((o) => `  ${o.action.padEnd(8)} ${o.step.padEnd(10)} ${o.uid}${o.detail ? `  (${o.detail})` : ""}`);
  lines.push(`  ${[...counts.entries()].map(([k, v]) => `${k} ${v}`).join(", ")}`);
  return lines.join("\n") + "\n";
}
