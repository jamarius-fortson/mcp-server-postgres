import { PermissionTier } from "../src/types.js";
import { makeHarness, parse, sentSql } from "./harness";

describe("pagination", () => {
  it("a read reaches the database exactly once", async () => {
    const h = makeHarness();
    await h.call("query", { sql: "SELECT id FROM public.users" });
    expect(h.pool.sent).toHaveLength(1);
  });

  it("never runs an unbounded COUNT(*) over the caller's query", async () => {
    const h = makeHarness();
    await h.call("query", { sql: "SELECT id FROM public.users" });
    expect(sentSql(h.pool)).not.toMatch(/count\(\*\)/i);
  });

  it("does not run EXPLAIN on every read", async () => {
    const h = makeHarness();
    await h.call("query", { sql: "SELECT id FROM public.users" });
    expect(sentSql(h.pool)).not.toMatch(/EXPLAIN/i);
  });

  it("computes has_more from one extra row rather than a count", async () => {
    const h = makeHarness({ env: { MAX_ROWS: "3" } });
    h.pool.respond("mcp_page", [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
    const res = parse(await h.call("query", { sql: "SELECT id FROM public.users", page_size: 3 }));
    expect(res.rows).toHaveLength(3);
    expect(res.has_more).toBe(true);
    expect(res.total_count).toBeNull();
    expect(h.pool.sent).toHaveLength(1);
  });

  it("reports has_more false on a short page", async () => {
    const h = makeHarness();
    h.pool.respond("mcp_page", [{ id: 1 }, { id: 2 }]);
    const res = parse(await h.call("query", { sql: "SELECT id FROM public.users", page_size: 10 }));
    expect(res.has_more).toBe(false);
    expect(res.rows).toHaveLength(2);
  });

  it("binds limit and offset as parameters, not string interpolation", async () => {
    const h = makeHarness();
    await h.call("query", {
      sql: "SELECT id FROM public.users WHERE org = $1",
      params: ["acme"],
      page: 3,
      page_size: 20,
    });
    const q = h.pool.queries[0];
    expect(q.sql).toMatch(/LIMIT \$2 OFFSET \$3/);
    expect(q.params).toEqual(["acme", 21, 40]);
  });

  it("clamps page_size to MAX_ROWS", async () => {
    const h = makeHarness({ env: { MAX_ROWS: "10" } });
    const res = parse(await h.call("query", { sql: "SELECT id FROM public.t", page_size: 900 }));
    expect(res.page_size).toBe(10);
    expect(h.pool.queries[0].params).toEqual([11, 0]);
  });

  it("computes a total only when asked, and says what it cost", async () => {
    const h = makeHarness();
    h.pool.respond("mcp_total", [{ mcp_total: "42" }]);
    const res = parse(
      await h.call("query", { sql: "SELECT id FROM public.users", include_total_count: true })
    );
    expect(res.total_count).toBe(42);
    expect(h.pool.sent).toHaveLength(2);
    expect(res.warnings.join(" ")).toMatch(/second full scan/i);
  });

  it("warns that an unordered page is not stable", async () => {
    const h = makeHarness();
    const res = parse(await h.call("query", { sql: "SELECT id FROM public.users", page: 2 }));
    expect(res.warnings.join(" ")).toMatch(/no top-level ORDER BY/i);
  });

  it("does not warn when the read is ordered", async () => {
    const h = makeHarness();
    const res = parse(
      await h.call("query", { sql: "SELECT id FROM public.users ORDER BY id", page: 2 })
    );
    expect(res.warnings.join(" ")).not.toMatch(/ORDER BY/i);
  });

  it("does not paginate a write", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE });
    await h.call("query", {
      sql: "UPDATE public.users SET active = true WHERE id = $1",
      params: [1],
    });
    expect(h.pool.queries[0].sql).toBe("UPDATE public.users SET active = true WHERE id = $1");
  });

  it("reports rows changed separately from rows returned", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE });
    h.pool.respond((sql) => sql.startsWith("UPDATE"), [], 7);
    const res = parse(
      await h.call("query", {
        sql: "UPDATE public.users SET active = true WHERE org = $1",
        params: ["acme"],
      })
    );
    expect(res.row_count).toBe(0);
    expect(res.affected_rows).toBe(7);
    expect(res.total_count).toBeNull();
  });

  it("reports affected_rows as null for a read", async () => {
    const h = makeHarness();
    const res = parse(await h.call("query", { sql: "SELECT id FROM public.users" }));
    expect(res.affected_rows).toBeNull();
  });
});

describe("column masking", () => {
  it("redacts configured columns on reads", async () => {
    const h = makeHarness({ env: { MASKED_COLUMNS: "ssn,password_hash" } });
    h.pool.respond("mcp_page", [{ id: 1, ssn: "111", password_hash: "x", email: "a@b.c" }]);
    const res = parse(await h.call("query", { sql: "SELECT id, ssn FROM public.users" }));
    expect(res.rows[0]).toEqual({
      id: 1,
      ssn: "[REDACTED]",
      password_hash: "[REDACTED]",
      email: "a@b.c",
    });
  });

  it("an empty MASKED_COLUMNS masks nothing and adds no empty key", async () => {
    const h = makeHarness({ env: { MASKED_COLUMNS: "" } });
    expect(h.config.maskedColumns).toEqual([]);
    h.pool.respond("mcp_page", [{ id: 1 }]);
    const res = parse(await h.call("query", { sql: "SELECT id FROM public.users" }));
    expect(res.rows[0]).toEqual({ id: 1 });
  });

  it("leaves the EXPLAIN plan unmasked", async () => {
    const h = makeHarness({ env: { MASKED_COLUMNS: "Plan" } });
    h.pool.respond("EXPLAIN", [{ "QUERY PLAN": [{ Plan: { "Node Type": "Seq Scan" } }] }]);
    const res = parse(await h.call("explain", { sql: "SELECT id FROM public.users" }));
    expect(res.plan[0].Plan["Node Type"]).toBe("Seq Scan");
  });
});

describe("audit logging", () => {
  it("emits one record for a read", async () => {
    const h = makeHarness();
    await h.call("query", { sql: "SELECT id FROM public.users" });
    expect(h.audit.entries).toHaveLength(1);
    expect(h.audit.entries[0]).toMatchObject({
      operation_type: "QUERY",
      provenance: "client",
      permission_tier: PermissionTier.READ_ONLY,
      affected_tables: ["public.users"],
      outcome: "SUCCESS",
      agent_identity: "mcp-server-postgres",
    });
  });

  it("emits records for a transaction, including BEGIN and COMMIT", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE });
    await h.call("transaction", {
      operations: [{ sql: "UPDATE public.t SET a = 1 WHERE id = $1", params: [1] }],
    });
    const ops = h.audit.entries.map((e) => e.operation_type);
    expect(ops).toEqual(["TRANSACTION", "TRANSACTION", "TRANSACTION"]);
    expect(h.audit.entries.filter((e) => e.provenance === "internal")).toHaveLength(2);
  });

  it("emits records for schema introspection", async () => {
    const h = makeHarness();
    await h.call("list_tables", { schema: "public" });
    expect(h.audit.entries).toHaveLength(1);
    expect(h.audit.entries[0]).toMatchObject({
      operation_type: "SCHEMA_INSPECTION",
      provenance: "internal",
    });
  });

  it("emits a record for DDL confirmation", async () => {
    const h = makeHarness({ tier: PermissionTier.DDL_ALLOWED });
    const prepared = parse(await h.call("query", { sql: "CREATE TABLE public.t (id int)" }));
    await h.call("confirm_ddl", { token: prepared.token });
    expect(h.audit.entries.map((e) => e.operation_type)).toEqual(["DDL"]);
  });

  it("emits a record when a statement fails", async () => {
    const h = makeHarness();
    h.pool.fail("mcp_page", new Error("relation does not exist"));
    const res = await h.call("query", { sql: "SELECT id FROM public.nope" });
    expect(res.isError).toBe(true);
    expect(h.audit.entries).toHaveLength(1);
    expect(h.audit.entries[0]).toMatchObject({
      outcome: "ERROR",
      error: "relation does not exist",
      row_count: null,
    });
  });

  it("records every table a statement touches", async () => {
    const h = makeHarness();
    await h.call("query", {
      sql: "SELECT u.id FROM public.users u JOIN sales.orders o ON o.uid = u.id",
    });
    expect(h.audit.entries[0].affected_tables).toEqual(["public.users", "sales.orders"]);
  });

  it("uses one session id for the life of the gateway", async () => {
    const h = makeHarness();
    await h.call("query", { sql: "SELECT id FROM public.a" });
    await h.call("query", { sql: "SELECT id FROM public.b" });
    expect(h.audit.entries[0].session_id).toBe(h.audit.entries[1].session_id);
    expect(h.audit.entries[0].session_id).toHaveLength(36);
  });
});

describe("describe_table", () => {
  function stubIntrospection(h: ReturnType<typeof makeHarness>) {
    h.pool.respond("information_schema.columns", [
      { column_name: "id", data_type: "integer", is_nullable: "NO", column_default: null },
      { column_name: "org_id", data_type: "integer", is_nullable: "YES", column_default: null },
    ]);
    h.pool.respond("pg_catalog.pg_index", [
      { index_name: "users_pkey", is_unique: true, is_primary: true, ordinal: 1, column_name: "id" },
      {
        index_name: "users_org_idx",
        is_unique: false,
        is_primary: false,
        ordinal: 1,
        column_name: "org_id",
      },
      {
        index_name: "users_org_idx",
        is_unique: false,
        is_primary: false,
        ordinal: 2,
        column_name: "id",
      },
    ]);
    h.pool.respond("pg_catalog.pg_constraint", [
      {
        constraint_name: "users_org_fk",
        column_name: "org_id",
        referenced_schema: "public",
        referenced_table: "orgs",
        referenced_column: "id",
        ordinal: 1,
      },
    ]);
  }

  it("returns real index columns", async () => {
    const h = makeHarness();
    stubIntrospection(h);
    const def = parse(await h.call("describe_table", { schema: "public", table: "users" }));
    const composite = def.indexes.find((i: any) => i.name === "users_org_idx");
    expect(composite.columns).toEqual(["org_id", "id"]);
    expect(composite.unique).toBe(false);
    expect(def.indexes.find((i: any) => i.name === "users_pkey").primary).toBe(true);
  });

  it("returns real foreign keys", async () => {
    const h = makeHarness();
    stubIntrospection(h);
    const def = parse(await h.call("describe_table", { schema: "public", table: "users" }));
    expect(def.foreign_keys).toEqual([
      {
        name: "users_org_fk",
        columns: ["org_id"],
        referencedSchema: "public",
        referencedTable: "orgs",
        referencedColumns: ["id"],
      },
    ]);
  });

  it("binds the schema and table as parameters", async () => {
    const h = makeHarness();
    stubIntrospection(h);
    await h.call("describe_table", { schema: "public", table: "users" });
    for (const q of h.pool.queries) {
      expect(q.params).toEqual(["public", "users"]);
      expect(q.sql).not.toContain("users'");
    }
  });

  it("reports an expression index member rather than dropping it", async () => {
    const h = makeHarness();
    h.pool.respond("information_schema.columns", []);
    h.pool.respond("pg_catalog.pg_index", [
      {
        index_name: "lower_email_idx",
        is_unique: false,
        is_primary: false,
        ordinal: 1,
        column_name: null,
      },
    ]);
    h.pool.respond("pg_catalog.pg_constraint", []);
    const def = parse(await h.call("describe_table", { table: "users" }));
    expect(def.indexes[0].columns).toEqual(["(expression)"]);
  });
});

describe("read replica routing", () => {
  it("sends reads to the replica when one is configured", async () => {
    const h = makeHarness({ withReplica: true });
    await h.call("query", { sql: "SELECT id FROM public.users" });
    expect(h.replica.sent).toHaveLength(1);
    expect(h.pool.sent).toHaveLength(0);
  });

  it("sends writes to the primary", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE, withReplica: true });
    await h.call("query", {
      sql: "UPDATE public.users SET a = 1 WHERE id = $1",
      params: [1],
    });
    expect(h.pool.sent).toHaveLength(1);
    expect(h.replica.sent).toHaveLength(0);
  });

  it("keeps a transaction on the primary", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE, withReplica: true });
    await h.call("transaction", { operations: [{ sql: "SELECT id FROM public.users" }] });
    expect(h.replica.sent).toHaveLength(0);
    expect(h.pool.sent).toEqual(expect.arrayContaining(["BEGIN", "COMMIT"]));
  });
});

describe("connection handling", () => {
  it("releases the client after a successful statement", async () => {
    const h = makeHarness();
    await h.call("query", { sql: "SELECT id FROM public.users" });
    expect(h.pool.releases).toBe(1);
  });

  it("releases the client after a failure", async () => {
    const h = makeHarness();
    h.pool.fail("mcp_page", new Error("boom"));
    await h.call("query", { sql: "SELECT id FROM public.users" });
    expect(h.pool.releases).toBe(1);
  });

  it("rolls back and releases when a transaction fails midway", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE });
    h.pool.fail("UPDATE public.b", new Error("constraint violation"));
    const res = await h.call("transaction", {
      operations: [
        { sql: "UPDATE public.a SET x = 1 WHERE id = $1", params: [1] },
        { sql: "UPDATE public.b SET x = 1 WHERE id = $1", params: [1] },
      ],
    });
    expect(res.isError).toBe(true);
    expect(h.pool.sent).toContain("ROLLBACK");
    expect(h.pool.sent).not.toContain("COMMIT");
    expect(h.pool.releases).toBe(1);
  });
});
