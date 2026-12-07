"use strict";
/**
 * Artillery processor: picks a seeded user for each virtual user, mints its token
 * and builds request bodies the way the iOS app sends them. Every flow starts with
 * one of the as* functions, which also refuses a non-local target unless
 * LOADTEST_ALLOW_PROD=1 — even when Artillery is run directly instead of via run.js.
 */
const { checkTarget } = require("./lib/target");
const { accessToken } = require("./lib/token");
const users = require("./lib/users");

const pop = users.population();
const sos = users.sosPool(pop);
/** People the steady mix drives: everyone but the SOS pool */
const steadyProtected = Math.max(1, sos.first);

// Shanghai, Toronto, London: spread so geocoding / nearby caches see different keys
const CITIES = [[31.2304, 121.4737], [43.6532, -79.3832], [51.5074, -0.1278]];

const rand = (n) => Math.floor(Math.random() * n);
const jitter = (x, spread) => x + (Math.random() - 0.5) * spread;

let checked;
function guard(context) {
  if (checked === undefined) checked = checkTarget(context.vars.target);
  if (!checked.ok) throw new Error(`[loadtest] ${checked.reason}`);
}

function as(context, uid) {
  guard(context);
  const [lat, lng] = CITIES[rand(CITIES.length)];
  const v = context.vars;
  v.uid = uid;
  v.token = accessToken(uid);
  v.lat = Number(jitter(lat, 0.2).toFixed(6));
  v.lng = Number(jitter(lng, 0.2).toFixed(6));
  v.accuracy = 5 + rand(60);
  v.battery = Number((0.15 + Math.random() * 0.85).toFixed(2));
  v.now = new Date().toISOString();
  v.speed = Number((Math.random() * 15).toFixed(1));
}

/** Refresh the time and nudge the position between requests of one flow */
function move(context, _events, done) {
  const v = context.vars;
  v.now = new Date().toISOString();
  v.lat = Number(jitter(v.lat, 0.002).toFixed(6));
  v.lng = Number(jitter(v.lng, 0.002).toFixed(6));
  done();
}

module.exports = {
  asProtected(context, _events, done) {
    as(context, users.protectedId(rand(steadyProtected)));
    done();
  },
  asGuardian(context, _events, done) {
    const g = rand(pop.guardianCount);
    as(context, users.guardianId(g));
    context.vars.personId = users.protectedId(users.watchedBy(g, pop)[0]);
    done();
  },
  /** A guardian of someone in the SOS pool, woken by the SOS push */
  asSosGuardian(context, _events, done) {
    const p = sos.first + rand(sos.size);
    const g = Math.floor(p / 2) % pop.guardianCount;
    as(context, users.guardianId(g));
    context.vars.personId = users.protectedId(users.watchedBy(g, pop)[p % 2 === 0 ? 0 : 1]);
    done();
  },
  asRider(context, _events, done) {
    as(context, users.riderId(rand(pop.riderCount)));
    done();
  },
  asSosPerson(context, _events, done) {
    as(context, users.protectedId(sos.first + rand(sos.size)));
    context.vars.clientSOSId = `lt-${Date.now().toString(36)}-${rand(1e9).toString(36)}`;
    done();
  },
  move,
};
