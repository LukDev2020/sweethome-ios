/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  roots: ["<rootDir>/src"],
  testMatch: ["**/__tests__/**/*.test.ts"],
  testPathIgnorePatterns: ["/node_modules/", "e2e-bots"],
  moduleFileExtensions: ["ts", "js", "json"],
  clearMocks: true,
  forceExit: true,
  // Route suites spin up Express + the fake store; under load (parallel runs,
  // several agents on one machine) 5 s gave false timeouts.
  testTimeout: 15000,
};
