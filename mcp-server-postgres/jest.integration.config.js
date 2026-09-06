/**
 * Integration tests. These need a throwaway PostgreSQL and are NOT part of
 * `npm test`, which is fully offline.
 *
 *   docker run -d --name mcp-pg-test -e POSTGRES_PASSWORD=testpw \
 *     -e POSTGRES_DB=mcptest -p 55432:5432 postgres:16-alpine
 *   TEST_DATABASE_URL=postgresql://postgres:testpw@127.0.0.1:55432/mcptest \
 *     npm run test:integration
 *
 * Without TEST_DATABASE_URL every test in the suite skips itself.
 */
/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/tests-integration"],
  testMatch: ["**/*.itest.ts"],
  transform: {
    "^.+\\.tsx?$": ["ts-jest", { tsconfig: "<rootDir>/tsconfig.test.json" }],
  },
  moduleNameMapper: {
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
  testTimeout: 30000,
};
