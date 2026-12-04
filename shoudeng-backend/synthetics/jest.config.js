/** @type {import('ts-jest').JestConfigWithTsJest} */
const path = require("path");

module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/test"],
  testMatch: ["**/*.test.ts"],
  // The in-process test mounts the real Functions app (../functions/src): its
  // sources are compiled here too, without type-checking (they have their own tsc).
  transform: {
    "^.+\\.ts$": ["ts-jest", { tsconfig: "<rootDir>/tsconfig.jest.json" }],
  },
  // The real backend talks to Firestore through firebase-admin: point it at the
  // backend's own in-memory fake (functions/src/__tests__/helpers/fakeAdmin.ts).
  moduleNameMapper: {
    "^firebase-admin$": path.join(__dirname, "test/helpers/fakeAdminShim.ts"),
    "^firebase-admin/firestore$": path.join(__dirname, "test/helpers/fakeFirestoreShim.ts"),
    // ...and never at BigQuery (bots are skipped there anyway; reads return no rows)
    "^@google-cloud/bigquery$": path.join(__dirname, "test/helpers/fakeBigQuery.ts"),
  },
  moduleFileExtensions: ["ts", "js", "json"],
  clearMocks: true,
};
