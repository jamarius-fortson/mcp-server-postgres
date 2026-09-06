/**
 * Structural tests.
 *
 * The security story of this server is "there is exactly one way to reach
 * PostgreSQL". That is a property of the source layout, not of any single
 * function, so it is checked against the source itself: if someone adds a
 * second driver call site, this suite fails.
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..");
const SRC = join(ROOT, "src");

const sourceFiles = readdirSync(SRC)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => ({ name: f, text: readFileSync(join(SRC, f), "utf8") }));

describe("one choke point", () => {
  it("only gateway.ts talks to a database client", () => {
    const offenders = sourceFiles.filter(
      (f) => f.name !== "gateway.ts" && /\bclient\.query\s*\(|\bpool\.query\s*\(/.test(f.text)
    );
    expect(offenders.map((f) => f.name)).toEqual([]);
  });

  it("gateway.ts calls the driver from exactly one place", () => {
    const gateway = sourceFiles.find((f) => f.name === "gateway.ts")!.text;
    const calls = gateway.match(/\bclient\.query\s*\(/g) ?? [];
    expect(calls).toHaveLength(1);
  });

  it("the single call site is guarded by assertValidated", () => {
    const gateway = sourceFiles.find((f) => f.name === "gateway.ts")!.text;
    const dispatch = gateway.slice(gateway.indexOf("private async dispatch("));
    const guardAt = dispatch.indexOf("assertValidated(stmt)");
    const callAt = dispatch.indexOf("client.query(");
    expect(guardAt).toBeGreaterThan(-1);
    expect(callAt).toBeGreaterThan(guardAt);
  });

  it("only pool.ts imports the pg driver", () => {
    const importers = sourceFiles
      .filter((f) => /^import .*from "pg"/m.test(f.text))
      .map((f) => f.name);
    expect(importers).toEqual(["pool.ts"]);
  });

  it("only index.ts imports the MCP SDK, so the gateway is testable without it", () => {
    const importers = sourceFiles
      .filter((f) => /@modelcontextprotocol\/sdk/.test(f.text))
      .map((f) => f.name);
    expect(importers).toEqual(["index.ts"]);
  });

  it("SQL is only ever built from a validated statement plus a placeholder index", () => {
    // Pagination wraps and EXPLAIN prefixes the caller's statement. Those are
    // the only interpolations allowed into SQL text; a parameter *value* must
    // never be spliced in.
    const ALLOWED = [
      /\$\{stmt\.sql\}/g, // the validated statement itself
      /\$\{prefix\}/g, // "EXPLAIN (FORMAT JSON)" / "EXPLAIN (ANALYZE, FORMAT JSON)"
      /\$\{n \+ 1\}/g, // $N placeholder index, from the parameter count
      /\$\{n \+ 2\}/g,
      /\$\{stmt\.params\.length \+ 1\}/g,
    ];
    const offenders: string[] = [];
    let sqlBuildingLines = 0;
    for (const f of sourceFiles) {
      for (const line of f.text.split("\n")) {
        const buildsSql = /\$\{stmt\.sql\}/.test(line) || /FROM \(\$\{/.test(line);
        if (!buildsSql) continue;
        sqlBuildingLines++;
        let stripped = line;
        for (const pattern of ALLOWED) stripped = stripped.replace(pattern, "");
        if (/\$\{/.test(stripped)) offenders.push(`${f.name}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
    expect(sqlBuildingLines).toBeGreaterThan(0);
  });
});

describe("declared dependencies are real", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const allText = sourceFiles.map((f) => f.text).join("\n");

  it("every runtime dependency is imported by the sources", () => {
    const unused = Object.keys(pkg.dependencies).filter((dep) => {
      const escaped = dep.replace(/[/\\^$*+?.()|[\]{}]/g, "\\$&");
      // `from "dep"`, `from "dep/sub"`, and side-effect imports: `import "dep/config"`.
      const pattern = new RegExp(`(from|import) ["']${escaped}(/[^"']*)?["']`);
      return !pattern.test(allText);
    });
    expect(unused).toEqual([]);
  });

  it("every script a developer is told to run has its tooling declared", () => {
    const declared = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const tool of ["typescript", "jest", "ts-jest", "ts-node-dev"]) {
      expect(declared).toHaveProperty(tool);
    }
  });

  it("declares no script that cannot run", () => {
    const declared = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const [name, script] of Object.entries(pkg.scripts as Record<string, string>)) {
      const binary = script.split(/\s+/)[0];
      if (["node", "tsc", "jest", "ts-node-dev"].includes(binary)) continue;
      throw new Error(`script '${name}' runs unknown binary '${binary}'`);
    }
    expect(Object.keys(declared).length).toBeGreaterThan(0);
  });
});

describe("repository hygiene", () => {
  it("ships the LICENSE its badge claims", () => {
    const license = join(ROOT, "..", "LICENSE");
    expect(existsSync(license)).toBe(true);
    expect(readFileSync(license, "utf8")).toMatch(/MIT License/);
  });

  it("says plainly that nl_query is not implemented", () => {
    const readme = readFileSync(join(ROOT, "..", "README.md"), "utf8");
    expect(readme).toMatch(/nl_query is not implemented|Not configured in this build/i);
  });

  it("keeps a limitations section", () => {
    const readme = readFileSync(join(ROOT, "..", "README.md"), "utf8");
    expect(readme).toMatch(/## Limitations/);
  });

  it("ships a .env.example", () => {
    expect(existsSync(join(ROOT, ".env.example"))).toBe(true);
  });

  it("documents every environment variable the server reads", () => {
    const config = sourceFiles.find((f) => f.name === "config.ts")!.text;
    const referenced = new Set<string>();
    for (const m of config.matchAll(/env\.([A-Z][A-Z0-9_]+)/g)) referenced.add(m[1]);
    for (const m of config.matchAll(/int\(env, "([A-Z0-9_]+)"/g)) referenced.add(m[1]);

    const example = readFileSync(join(ROOT, ".env.example"), "utf8");
    const undocumented = [...referenced].filter((key) => !example.includes(key));
    expect(undocumented).toEqual([]);
  });

  it("the README documents every tool the server advertises", () => {
    // The canonical documentation is the repository README; the package README
    // points at it so there is only one copy to keep accurate.
    const readme =
      readFileSync(join(ROOT, "..", "README.md"), "utf8") +
      readFileSync(join(ROOT, "README.md"), "utf8");
    const { toolDefinitions } = require("../src/tools.js");
    const { loadConfig } = require("../src/config.js");
    const names = toolDefinitions(loadConfig({ DATABASE_URL: "postgresql://u:p@h:5432/d" })).map(
      (t: any) => t.name
    );
    for (const name of names) expect(readme).toContain(name);
  });
});
