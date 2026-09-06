/**
 * REPRODUCTION SUITE — written against the ORIGINAL code, before any fix.
 * Every test here asserts the behaviour the server claims to have. The ones
 * that fail are the audited defects. This file is evidence; after the refactor
 * each assertion is re-expressed against the new API in the permanent suite.
 */
import { FakePool } from "./fake-pg";

jest.mock("pg", () => {
  const { FakePool } = require("./fake-pg");
  return { Pool: FakePool };
});

const mockHandlers: any[] = [];

jest.mock("@modelcontextprotocol/sdk/server/index.js", () => ({
  Server: class {
    setRequestHandler(_schema: any, fn: any) {
      mockHandlers.push(fn);
    }
    async connect() {}
  },
}));

jest.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {},
}));

jest.mock("@modelcontextprotocol/sdk/types.js", () => ({
  ListToolsRequestSchema: { id: "list" },
  CallToolRequestSchema: { id: "call" },
}));

type Handler = (req: any) => Promise<any>;

function bootServer(env: Record<string, string> = {}): { call: Handler; pool: FakePool } {
  jest.resetModules();
  mockHandlers.length = 0;
  FakePool.reset();
  Object.assign(process.env, { PERMISSION_TIER: "READ_ONLY", ...env });
  require("../src/index.js");
  const call = mockHandlers[1] as Handler;
  return { call, pool: FakePool.last };
}

function text(res: any): string {
  return res.content[0].text as string;
}

const ORIGINAL_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("DEFECT 2 — the transaction tool bypasses the validator", () => {
  it("a READ_ONLY deployment must not be able to DROP a table via transaction", async () => {
    const { call, pool } = bootServer({ PERMISSION_TIER: "READ_ONLY" });
    const res = await call({
      params: {
        name: "transaction",
        arguments: { operations: [{ sql: "DROP TABLE public.users", params: [] }] },
      },
    });
    expect(pool.sent.join(" | ")).not.toMatch(/DROP TABLE/i);
    expect(res.isError).toBe(true);
  });

  it("a READ_ONLY deployment must not be able to DELETE via transaction", async () => {
    const { call, pool } = bootServer({ PERMISSION_TIER: "READ_ONLY" });
    await call({
      params: {
        name: "transaction",
        arguments: { operations: [{ sql: "DELETE FROM public.users", params: [] }] },
      },
    });
    expect(pool.sent.join(" | ")).not.toMatch(/DELETE/i);
  });

  it("an unbounded DELETE must be rejected inside a transaction at READ_WRITE too", async () => {
    const { call, pool } = bootServer({ PERMISSION_TIER: "READ_WRITE" });
    await call({
      params: {
        name: "transaction",
        arguments: { operations: [{ sql: "DELETE FROM public.orders", params: [] }] },
      },
    });
    expect(pool.sent.join(" | ")).not.toMatch(/DELETE/i);
  });

  it("TRUNCATE must be rejected inside a transaction", async () => {
    const { call, pool } = bootServer({ PERMISSION_TIER: "ADMIN" });
    await call({
      params: {
        name: "transaction",
        arguments: { operations: [{ sql: "TRUNCATE public.users", params: [] }] },
      },
    });
    expect(pool.sent.join(" | ")).not.toMatch(/TRUNCATE/i);
  });

  it("masked columns must also be redacted in transaction results", async () => {
    const { call, pool } = bootServer({
      PERMISSION_TIER: "READ_WRITE",
      MASKED_COLUMNS: "ssn",
    });
    pool.respond("public.people", [{ id: 1, ssn: "123-45-6789" }]);
    const res = await call({
      params: {
        name: "transaction",
        arguments: {
          operations: [
            { sql: "UPDATE public.people SET name = $1 WHERE id = $2 RETURNING id, ssn", params: ["a", 1] },
          ],
        },
      },
    });
    expect(text(res)).not.toContain("123-45-6789");
  });
});

describe("DEFECT 2 — the explain tool bypasses the validator", () => {
  it("EXPLAIN of a write must be rejected at READ_ONLY", async () => {
    const { call, pool } = bootServer({ PERMISSION_TIER: "READ_ONLY" });
    const res = await call({
      params: { name: "explain", arguments: { sql: "DELETE FROM public.users WHERE id = 1" } },
    });
    expect(pool.sent.join(" | ")).not.toMatch(/DELETE/i);
    expect(res.isError).toBe(true);
  });
});

describe("DEFECT 8 — explain ignores the analyze flag", () => {
  it("analyze:true must produce EXPLAIN (ANALYZE ...)", async () => {
    const { call, pool } = bootServer({ PERMISSION_TIER: "READ_ONLY" });
    await call({
      params: { name: "explain", arguments: { sql: "SELECT id FROM public.users", analyze: true } },
    });
    expect(pool.sent.join(" | ")).toMatch(/ANALYZE/i);
  });
});

describe("DEFECT 3 — nl_query is a hardcoded string", () => {
  it("must report that no NL->SQL provider is configured, as an error", async () => {
    const { call } = bootServer();
    const res = await call({ params: { name: "nl_query", arguments: { request: "how many users" } } });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/not configured/i);
  });
});

describe("DEFECT 5 — every read runs three times", () => {
  it("a single read must reach the database exactly once", async () => {
    const { call, pool } = bootServer();
    await call({ params: { name: "query", arguments: { sql: "SELECT 1 AS n" } } });
    expect(pool.sent).toHaveLength(1);
  });

  it("must never run an unbounded COUNT(*) over the user query", async () => {
    const { call, pool } = bootServer();
    await call({ params: { name: "query", arguments: { sql: "SELECT 1 AS n" } } });
    expect(pool.sent.join(" | ")).not.toMatch(/COUNT\(\*\)/i);
  });
});

describe("NEW DEFECT — a query containing the substring LIMIT skips pagination", () => {
  it("must still bound a read whose text contains the word LIMIT", async () => {
    const { call, pool } = bootServer();
    await call({ params: { name: "query", arguments: { sql: "SELECT 1 AS credit_limit" } } });
    expect(pool.sent.join(" | ")).toMatch(/LIMIT \$?\d+/i);
  });
});

describe("NEW DEFECT — statement stacking reaches the driver", () => {
  it("a stacked CREATE SCHEMA must never be sent to PostgreSQL from a READ_ONLY tier", async () => {
    const { call, pool } = bootServer({ PERMISSION_TIER: "READ_ONLY" });
    await call({
      params: { name: "query", arguments: { sql: "SELECT 1 LIMIT 1; CREATE SCHEMA evil" } },
    });
    expect(pool.sent.join(" | ")).not.toMatch(/CREATE SCHEMA/i);
  });
});

describe("NEW DEFECT — MAX_ROWS is documented but never enforced", () => {
  it("clamps page_size to MAX_ROWS", async () => {
    const { call, pool } = bootServer({ MAX_ROWS: "10" });
    await call({ params: { name: "query", arguments: { sql: "SELECT 1 AS n", page_size: 500 } } });
    const limits = pool.sent.join(" | ").match(/LIMIT (\d+)/i);
    expect(limits && Number(limits[1])).toBeLessThanOrEqual(10);
  });
});

describe("NEW DEFECT — an unrecognised PERMISSION_TIER fails open", () => {
  it("refuses to start with a tier that is not one of the four documented values", () => {
    expect(() => bootServer({ PERMISSION_TIER: "READONLY" })).toThrow();
  });
});

describe("DEFECT 6 — describe_table fabricates index columns and foreign keys", () => {
  it("returns real index columns and foreign keys", async () => {
    const { call, pool } = bootServer();
    pool.respond("information_schema.columns", [
      { column_name: "id", data_type: "integer", is_nullable: "NO", column_default: null },
    ]);
    pool.respond(
      (s) => /pg_index|pg_indexes/i.test(s),
      [{ index_name: "users_pkey", column_name: "id", is_unique: true, is_primary: true, ord: 1 }]
    );
    pool.respond(
      (s) => /pg_constraint|referential_constraints/i.test(s),
      [
        {
          constraint_name: "users_org_fk",
          column_name: "org_id",
          referenced_schema: "public",
          referenced_table: "orgs",
          referenced_column: "id",
        },
      ]
    );
    const res = await call({
      params: { name: "describe_table", arguments: { schema: "public", table: "users" } },
    });
    const def = JSON.parse(text(res));
    expect(def.foreign_keys.length).toBeGreaterThan(0);
    expect(def.indexes[0].columns.length).toBeGreaterThan(0);
  });
});

describe("DEFECT 7 — audit logging only happens for query()", () => {
  it("emits an audit record for a transaction", async () => {
    const { Database } = require("../src/db.js");
    const spy = jest.spyOn(Database.prototype as any, "logAudit");
    const db = new Database();
    await db.executeTransaction([{ sql: "UPDATE public.t SET a = 1 WHERE id = 1", params: [] }]);
    expect(spy).toHaveBeenCalled();
  });

  it("emits an audit record for schema introspection", async () => {
    const { Database } = require("../src/db.js");
    const spy = jest.spyOn(Database.prototype as any, "logAudit");
    const db = new Database();
    await db.listTables("public");
    expect(spy).toHaveBeenCalled();
  });

  it("emits an audit record for DDL confirmation", async () => {
    const { Database } = require("../src/db.js");
    const spy = jest.spyOn(Database.prototype as any, "logAudit");
    const db = new Database();
    const token = db.generateDDLToken("CREATE TABLE public.t (id int)");
    await db.confirmDDL(token);
    expect(spy).toHaveBeenCalled();
  });

  it("emits an audit record when a query fails", async () => {
    const { Database } = require("../src/db.js");
    const spy = jest.spyOn(Database.prototype as any, "logAudit");
    const db = new Database();
    FakePool.last.fail("boom", new Error("boom"));
    await expect(db.query("SELECT boom")).rejects.toThrow();
    expect(spy).toHaveBeenCalled();
  });
});

describe("DDL confirmation token quality", () => {
  it("uses a token with meaningful entropy", () => {
    const { Database } = require("../src/db.js");
    const db = new Database();
    const token = db.generateDDLToken("CREATE TABLE public.t (id int)");
    expect(token.length).toBeGreaterThanOrEqual(16);
  });

  it("a token is single-use even when the DDL execution fails", async () => {
    const { Database } = require("../src/db.js");
    const db = new Database();
    FakePool.last.fail("CREATE TABLE", new Error("syntax error"));
    const token = db.generateDDLToken("CREATE TABLE public.t (id int)");
    await expect(db.confirmDDL(token)).rejects.toThrow();
    await expect(db.confirmDDL(token)).rejects.toThrow(/Invalid or expired/i);
  });
});
