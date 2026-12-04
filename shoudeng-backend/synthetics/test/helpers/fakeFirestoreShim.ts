/** jest moduleNameMapper target for "firebase-admin/firestore" (see fakeAdminShim.ts). */
{
const load = () => require("../../../functions/src/__tests__/helpers/fakeAdmin").fakeFirestoreSubmodule;
const shim: Record<string, unknown> = {};
for (const k of ["Timestamp", "FieldValue", "getFirestore"]) {
  Object.defineProperty(shim, k, { enumerable: true, get: () => load()[k] });
}
module.exports = shim;
}
