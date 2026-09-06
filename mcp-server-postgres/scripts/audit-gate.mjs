#!/usr/bin/env node
/**
 * Dependency audit gate.
 *
 * `npm audit` alone is a bad CI step: it is either red forever because of one
 * advisory nobody can act on, or it is turned down to a threshold that hides
 * the next real one. This gate keeps the threshold at "any advisory fails" and
 * makes the exceptions explicit, reviewable and dated instead.
 *
 * It fails when:
 *   - an advisory is reported that is not in audit-allowlist.json;
 *   - an allowlist entry is past its `review_by` date;
 *   - an allowlist entry no longer matches any reported advisory (a stale
 *     suppression, which would otherwise sit there hiding a future problem).
 *
 * The last rule is the one that keeps this honest over time: a suppression has
 * to be deleted once the underlying advisory is fixed, or CI goes red.
 *
 * Scope: production dependencies (`--omit=dev`). Development advisories are
 * fixed rather than allowlisted -- see the commit that regenerated the
 * lockfile -- because dev tooling has non-breaking upgrades far more often.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ALLOWLIST = join(ROOT, "audit-allowlist.json");

function runAudit() {
  // `npm audit` exits non-zero when it finds anything, so a non-zero exit is
  // expected and the JSON on stdout is what matters.
  // A fixed command string with no interpolation: npm is a .cmd shim on Windows
  // that recent Node refuses to spawn without a shell, and passing an argument
  // array alongside `shell: true` is deprecated because the arguments would be
  // concatenated unescaped. There is nothing to escape here.
  try {
    return execSync("npm audit --omit=dev --json", {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    if (typeof error.stdout === "string" && error.stdout.trim()) return error.stdout;
    throw error;
  }
}

const report = JSON.parse(runAudit());
if (report.error) {
  console.error(`npm audit failed: ${report.error.summary ?? JSON.stringify(report.error)}`);
  process.exit(2);
}

/** Flatten `npm audit --json` into one row per advisory URL. */
const found = new Map();
for (const vuln of Object.values(report.vulnerabilities ?? {})) {
  for (const via of vuln.via ?? []) {
    if (typeof via !== "object" || !via.url) continue;
    found.set(via.url, {
      url: via.url,
      module: via.name ?? vuln.name,
      severity: via.severity ?? vuln.severity,
      title: via.title ?? "(no title)",
    });
  }
}

const allowlist = JSON.parse(readFileSync(ALLOWLIST, "utf8"));
const today = new Date().toISOString().slice(0, 10);
const allowed = new Map((allowlist.exceptions ?? []).map((e) => [e.url, e]));

const failures = [];

for (const [url, advisory] of found) {
  const exception = allowed.get(url);
  if (!exception) {
    failures.push(
      `NEW ADVISORY  ${advisory.severity.toUpperCase()}  ${advisory.module}\n` +
        `    ${advisory.title}\n` +
        `    ${url}\n` +
        `    Fix it, or add a dated exception to audit-allowlist.json explaining why it does not apply.`
    );
    continue;
  }
  if (exception.review_by < today) {
    failures.push(
      `EXPIRED EXCEPTION  ${advisory.module}\n` +
        `    ${url}\n` +
        `    review_by was ${exception.review_by}; today is ${today}. Re-assess it and move the date or fix the issue.`
    );
  }
}

for (const [url, exception] of allowed) {
  if (!found.has(url)) {
    failures.push(
      `STALE EXCEPTION  ${exception.module ?? url}\n` +
        `    ${url}\n` +
        `    No longer reported by npm audit. Delete this entry from audit-allowlist.json.`
    );
  }
}

const suppressed = [...found.keys()].filter((u) => allowed.has(u)).length;

if (failures.length > 0) {
  console.error("Dependency audit gate FAILED\n");
  for (const failure of failures) console.error(`  ${failure}\n`);
  process.exit(1);
}

console.log(
  `Dependency audit gate passed: ${found.size} advisory/advisories in production ` +
    `dependencies, ${suppressed} covered by a dated exception, 0 unreviewed.`
);
for (const [url, exception] of allowed) {
  console.log(`  allowed until ${exception.review_by}: ${exception.module} ${url}`);
}
