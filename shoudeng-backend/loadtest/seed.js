#!/usr/bin/env node
"use strict";
/**
 * Seed (or --delete) the load-test population: users, guardian links, rider crews.
 *
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 LOADTEST_USERS=200 node seed.js
 *
 * Default: the Firestore emulator only. A staging project needs
 * LOADTEST_ALLOW_PROD=1 LOADTEST_PROJECT=<staging-project-id> and Application
 * Default Credentials for it. The production project is refused outright.
 */
const path = require("path");
const { createRequire } = require("module");
const { PRODUCTION_PROJECT } = require("./lib/target");
const u = require("./lib/users");

// firebase-admin comes from the functions package (same version the api uses)
const requireFromFunctions = createRequire(path.join(__dirname, "..", "functions", "package.json"));

function config() {
  const emulator = process.env.FIRESTORE_EMULATOR_HOST;
  const project = process.env.LOADTEST_PROJECT || (emulator ? "demo-loadtest" : undefined);
  if (!project) throw new Error("set FIRESTORE_EMULATOR_HOST (emulator) or LOADTEST_PROJECT (staging)");
  if (project === PRODUCTION_PROJECT) throw new Error(`${PRODUCTION_PROJECT} is production: never seeded`);
  if (!emulator && process.env.LOADTEST_ALLOW_PROD !== "1") {
    throw new Error("not the emulator: set LOADTEST_ALLOW_PROD=1 deliberately to seed a staging project");
  }
  return { project, emulator };
}

function docs(pop) {
  const out = [];
  const now = new Date();
  const user = (id, data) => out.push([`users/${id}`, { displayName: id, locale: "en", loadtest: true, createdAt: now, ...data }]);
  for (let i = 0; i < pop.protectedCount; i++) user(u.protectedId(i), { role: "protected" });
  for (let g = 0; g < pop.guardianCount; g++) {
    user(u.guardianId(g), { role: "guardian" });
    for (const p of new Set(u.watchedBy(g, pop))) {
      out.push([`guardian_links/${u.guardianId(g)}_${u.protectedId(p)}`, {
        guardianId: u.guardianId(g), protectedPersonId: u.protectedId(p), status: "active",
        permissions: { canSeeLocation: true }, createdAt: now, loadtest: true,
      }]);
    }
  }
  const crews = new Map();
  for (let r = 0; r < pop.riderCount; r++) {
    const crew = u.crewId(r);
    user(u.riderId(r), { role: "rider", crewId: crew, riderOnShift: true });
    if (!crews.has(crew)) crews.set(crew, []);
    crews.get(crew).push(u.riderId(r));
  }
  for (const [crew, memberIds] of crews) {
    out.push([`crews/${crew}`, { name: crew, ownerId: memberIds[0], memberIds, inviteCode: crew.toUpperCase(), createdAt: now, loadtest: true }]);
  }
  return out;
}

async function main() {
  const { project, emulator } = config();
  const admin = requireFromFunctions("firebase-admin");
  admin.initializeApp({ projectId: project });
  const db = admin.firestore();
  const pop = u.population();
  const del = process.argv.includes("--delete");
  const all = docs(pop);
  for (let i = 0; i < all.length; i += 400) {
    const batch = db.batch();
    for (const [p, data] of all.slice(i, i + 400)) del ? batch.delete(db.doc(p)) : batch.set(db.doc(p), data);
    await batch.commit();
  }
  console.log(`[seed] ${del ? "deleted" : "wrote"} ${all.length} docs (${pop.protectedCount} protected, ${pop.guardianCount} guardians, ${pop.riderCount} riders) in ${emulator ? `emulator ${emulator}` : project}`);
}

main().catch((e) => { console.error(`[seed] ${e.message}`); process.exit(1); });
