"use strict";
/**
 * The seeded population (seed.js) and the load generator (processor.js) must agree
 * on user ids. Mix from .claude/audit-2026-12-05/concurrency.md: 60 % protected,
 * 30 % guardians, 10 % riders. Every id starts with "lt-" so a staging project can
 * be cleaned up (seed.js --delete).
 */

function population(total = Number(process.env.LOADTEST_USERS || 200)) {
  const n = Math.max(10, Math.floor(total));
  const protectedCount = Math.round(n * 0.6);
  const guardianCount = Math.round(n * 0.3);
  const riderCount = Math.max(1, n - protectedCount - guardianCount);
  return { total: n, protectedCount, guardianCount, riderCount };
}

const protectedId = (i) => `lt-p-${i}`;
const guardianId = (i) => `lt-g-${i}`;
const riderId = (i) => `lt-r-${i}`;
/** 10 riders per crew (a delivery-station crew) */
const CREW_SIZE = 10;
const crewId = (riderIndex) => `lt-crew-${Math.floor(riderIndex / CREW_SIZE)}`;
/** Each guardian watches two people; most people have one guardian, some two (wraps around). */
const watchedBy = (g, pop) => [(2 * g) % pop.protectedCount, (2 * g + 1) % pop.protectedCount];

/**
 * The last 10 % of protected people are reserved for SOS bursts, so a burst never
 * lands on someone the steady mix is also driving (SOS trigger is idempotent per
 * person and rate-limited 20/h).
 */
function sosPool(pop) {
  const size = Math.max(1, Math.floor(pop.protectedCount / 10));
  return { first: pop.protectedCount - size, size };
}

module.exports = { population, protectedId, guardianId, riderId, crewId, watchedBy, sosPool, CREW_SIZE };
