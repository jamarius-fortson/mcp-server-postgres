/**
 * The bypass suite.
 *
 * These tests attack the gateway from the outside, through the tool interface,
 * exactly the way an MCP client would. Each one takes a route to the database
 * that used to skip the validator and asserts that nothing reached the driver.
 *
 * Against the original code every test in this file failed: the transaction and
 * explain handlers never called validate(), and statement stacking reached
 * PostgreSQL through the query handler.
 */
import { PermissionTier } from "../src/types.js";
import { assertValidated, SQLValidator, ValidatedStatement } from "../src/validation.js";
import { makeHarness, parse, sentSql } from "./harness";

describe("the transaction tool cannot skip the validator", () => {
  it("READ_ONLY cannot DROP a table", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_ONLY });
    const res = await h.call("transaction", {
      operations: [{ sql: "DROP TABLE public.users" }],
    });
    expect(res.isError).toBe(true);
    expect(sentSql(h.pool)).not.toMatch(/DROP TABLE/i);
    // Not even BEGIN: validation happens before a connection is borrowed.
    expect(h.pool.sent).toHaveLength(0);
  });

  it("READ_ONLY cannot DELETE", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_ONLY });
    const res = await h.call("transaction", {
      operations: [{ sql: "DELETE FROM public.users WHERE id = $1", params: [1] }],
    });
    expect(res.isError).toBe(true);
    expect(sentSql(h.pool)).not.toMatch(/DELETE/i);
  });

  it("READ_WRITE cannot run an unbounded DELETE", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE });
    const res = await h.call("transaction", {
      operations: [{ sql: "DELETE FROM public.orders" }],
    });
    expect(res.isError).toBe(true);
    expect(parse2(res)).toMatch(/UNBOUNDED WRITE/i);
    expect(sentSql(h.pool)).not.toMatch(/DELETE/i);
  });

  it("ADMIN cannot TRUNCATE", async () => {
    const h = makeHarness({ tier: PermissionTier.ADMIN });
    const res = await h.call("transaction", { operations: [{ sql: "TRUNCATE public.users" }] });
    expect(res.isError).toBe(true);
    expect(sentSql(h.pool)).not.toMatch(/TRUNCATE/i);
  });

  it("READ_WRITE cannot smuggle DDL past the confirmation flow in a transaction", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE });
    const res = await h.call("transaction", {
      operations: [
        { sql: "UPDATE public.users SET active = true WHERE id = $1", params: [1] },
        { sql: "CREATE TABLE public.backdoor (id int)" },
      ],
    });
    expect(res.isError).toBe(true);
    // The whole batch is validated before BEGIN, so the legal first statement
    // must not have run either.
    expect(h.pool.sent).toHaveLength(0);
  });

  it("a stacked statement inside a transaction operation is rejected", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE });
    const res = await h.call("transaction", {
      operations: [
        { sql: "UPDATE public.t SET a = 1 WHERE id = 1; DROP TABLE public.t", params: [] },
      ],
    });
    expect(res.isError).toBe(true);
    expect(sentSql(h.pool)).not.toMatch(/DROP TABLE/i);
  });

  it("masked columns are redacted in transaction results too", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE, env: { MASKED_COLUMNS: "ssn" } });
    h.pool.respond("public.people", [{ id: 1, ssn: "123-45-6789" }]);
    const res = await h.call("transaction", {
      operations: [
        {
          sql: "UPDATE public.people SET name = $1 WHERE id = $2 RETURNING id, ssn",
          params: ["a", 1],
        },
      ],
    });
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).not.toContain("123-45-6789");
    expect(res.content[0].text).toContain("[REDACTED]");
  });

  it("a read inside a transaction is still bounded", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE, env: { MAX_ROWS: "25" } });
    await h.call("transaction", {
      operations: [{ sql: "SELECT id FROM public.big_table" }],
    });
    expect(sentSql(h.pool)).toMatch(/LIMIT \$1/);
    expect(h.pool.queries.some((q) => q.params.includes(25))).toBe(true);
  });
});

describe("the explain tool cannot skip the validator", () => {
  it("READ_ONLY cannot EXPLAIN a DELETE", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_ONLY });
    const res = await h.call("explain", { sql: "DELETE FROM public.users WHERE id = 1" });
    expect(res.isError).toBe(true);
    expect(h.pool.sent).toHaveLength(0);
  });

  it("READ_ONLY cannot EXPLAIN a stacked statement", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_ONLY });
    const res = await h.call("explain", { sql: "SELECT 1; DROP TABLE public.users" });
    expect(res.isError).toBe(true);
    expect(sentSql(h.pool)).not.toMatch(/DROP/i);
  });

  it("EXPLAIN ANALYZE is refused for writes because it would execute them", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE });
    const res = await h.call("explain", {
      sql: "DELETE FROM public.users WHERE id = $1",
      params: [1],
      analyze: true,
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/executes the statement/i);
    expect(h.pool.sent).toHaveLength(0);
  });

  it("analyze:true is honoured for reads", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_ONLY });
    await h.call("explain", { sql: "SELECT id FROM public.users", analyze: true });
    expect(sentSql(h.pool)).toMatch(/EXPLAIN \(ANALYZE, FORMAT JSON\)/);
  });

  it("analyze defaults to off", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_ONLY });
    await h.call("explain", { sql: "SELECT id FROM public.users" });
    expect(sentSql(h.pool)).toMatch(/EXPLAIN \(FORMAT JSON\)/);
    expect(sentSql(h.pool)).not.toMatch(/ANALYZE/);
  });
});

describe("the query tool cannot skip the validator", () => {
  it("a stacked CREATE SCHEMA never reaches the driver", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_ONLY });
    const res = await h.call("query", { sql: "SELECT 1 LIMIT 1; CREATE SCHEMA evil" });
    expect(res.isError).toBe(true);
    expect(h.pool.sent).toHaveLength(0);
  });

  it("a read whose text contains the word LIMIT is still paginated", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_ONLY });
    await h.call("query", { sql: "SELECT credit_limit FROM public.accounts" });
    expect(sentSql(h.pool)).toMatch(/AS mcp_page LIMIT \$1 OFFSET \$2/);
  });

  it("a caller's own LIMIT does not remove the server's bound", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_ONLY, env: { MAX_ROWS: "50" } });
    await h.call("query", { sql: "SELECT id FROM public.t LIMIT 100000" });
    const q = h.pool.queries[0];
    expect(q.sql).toMatch(/AS mcp_page LIMIT/);
    expect(q.params).toContain(51); // page_size + 1
  });

  it("DDL is never executed by the query tool, even at ADMIN", async () => {
    const h = makeHarness({ tier: PermissionTier.ADMIN });
    const res = await h.call("query", { sql: "DROP TABLE public.users" });
    expect(parse(res).status).toBe("confirmation_required");
    expect(h.pool.sent).toHaveLength(0);
  });

  it("DDL disguised by a leading comment is still routed to confirmation", async () => {
    const h = makeHarness({ tier: PermissionTier.ADMIN });
    const res = await h.call("query", { sql: "/* just a view */ DROP TABLE public.users" });
    expect(parse(res).status).toBe("confirmation_required");
    expect(h.pool.sent).toHaveLength(0);
  });

  it("runQuery refuses DDL outright, so no caller can route around submit()", async () => {
    const h = makeHarness({ tier: PermissionTier.ADMIN });
    await expect(h.gateway.runQuery("DROP TABLE public.users")).rejects.toThrow(
      /two-phase confirmation/i
    );
    expect(h.pool.sent).toHaveLength(0);
  });
});

describe("the executor accepts nothing but a ValidatedStatement", () => {
  it("assertValidated rejects a look-alike object", () => {
    const forged = {
      sql: "DROP TABLE public.users",
      params: [],
      kind: "READ",
      tables: [],
      provenance: "client",
      tableNames: [],
    };
    expect(() => assertValidated(forged)).toThrow(/did not come from the validator/i);
  });

  it("ValidatedStatement cannot be constructed from outside the module", () => {
    expect(() => new (ValidatedStatement as any)("DROP TABLE public.users")).toThrow();
  });

  it("trustInternal refuses any statement that is not a registered constant", () => {
    const v = new SQLValidator(PermissionTier.ADMIN);
    expect(() => v.trustInternal("DROP TABLE public.users", [], [])).toThrow(
      /not a registered internal statement/i
    );
  });

  it("trustInternal accepts the registered introspection statements", () => {
    const v = new SQLValidator(PermissionTier.READ_ONLY);
    const { INTERNAL_SQL } = require("../src/internal-sql.js");
    const stmt = v.trustInternal(INTERNAL_SQL.LIST_TABLES, ["public"], [
      "information_schema.tables",
    ]);
    expect(stmt.provenance).toBe("internal");
    expect(() => assertValidated(stmt)).not.toThrow();
  });
});

describe("dangerous function denylist", () => {
  it("READ_ONLY cannot call pg_read_file", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_ONLY });
    const res = await h.call("query", { sql: "SELECT pg_read_file('/etc/passwd') AS x" });
    expect(res.isError).toBe(true);
    expect(h.pool.sent).toHaveLength(0);
  });

  it("ADMIN may call it", async () => {
    const h = makeHarness({ tier: PermissionTier.ADMIN });
    const res = await h.call("query", { sql: "SELECT pg_read_file('/etc/passwd') AS x" });
    expect(res.isError).toBeUndefined();
  });
});

describe("client SQL may not steer transaction or session state", () => {
  it.each(["BEGIN", "COMMIT", "ROLLBACK", "SET search_path TO evil", "DISCARD ALL"])(
    "rejects %s",
    async (sql) => {
      const h = makeHarness({ tier: PermissionTier.READ_WRITE });
      const res = await h.call("query", { sql });
      expect(res.isError).toBe(true);
      expect(h.pool.sent).toHaveLength(0);
    }
  );
});

function parse2(res: { content: { text: string }[] }): string {
  return res.content[0].text;
}
