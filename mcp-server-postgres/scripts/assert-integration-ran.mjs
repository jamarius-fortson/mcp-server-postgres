#!/usr/bin/env node
/**
 * Guard for the integration job.
 *
 * The integration suite uses `describe.skip` when TEST_DATABASE_URL is unset,
 * so with no database it reports "13 skipped" and exits 0. That is right for a
 * developer running `npm test` offline and wrong for CI, where a database that
 * failed to come up would look exactly like a green build.
 *
 * Reads jest's --json report and fails if anything was skipped or nothing ran.
 */
import { readFileSync } from "node:fs";

const path = process.argv[2];
if (!path) {
  console.error("usage: assert-integration-ran.mjs <jest-json-report>");
  process.exit(2);
}

const report = JSON.parse(readFileSync(path, "utf8"));
const passed = report.numPassedTests ?? 0;
const skipped = (report.numPendingTests ?? 0) + (report.numTodoTests ?? 0);
const failed = report.numFailedTests ?? 0;

console.log(`integration results: ${passed} passed, ${failed} failed, ${skipped} skipped`);

if (failed > 0) {
  console.error(`FAIL: ${failed} integration test(s) failed.`);
  process.exit(1);
}
if (skipped > 0) {
  console.error(
    `FAIL: ${skipped} integration test(s) were skipped. In CI the database is a service ` +
      `container and TEST_DATABASE_URL is always set, so a skip means it never connected.`
  );
  process.exit(1);
}
if (passed === 0) {
  console.error("FAIL: the integration suite ran no tests at all.");
  process.exit(1);
}
console.log("Integration suite ran against a real database.");
