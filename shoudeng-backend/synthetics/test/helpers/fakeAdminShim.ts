/**
 * jest moduleNameMapper target for "firebase-admin": the backend's own in-memory fake
 * (functions/src/__tests__/helpers/fakeAdmin.ts). Getters, so the circular load
 * (fakeAdmin → services/apns → firebase-admin → here) resolves lazily.
 */
{
const load = () => require("../../../functions/src/__tests__/helpers/fakeAdmin").fakeAdminModule;
const keys = ["initializeApp", "apps", "firestore", "auth", "storage", "messaging", "credential", "app"];
const shim: Record<string, unknown> = {};
for (const k of keys) Object.defineProperty(shim, k, { enumerable: true, get: () => load()[k] });
module.exports = shim;
}
