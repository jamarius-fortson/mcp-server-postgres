import { NlToSqlProvider } from "../src/nl.js";
import { toolDefinitions } from "../src/tools.js";
import { PermissionTier } from "../src/types.js";
import { makeHarness, parse } from "./harness";

describe("nl_query", () => {
  it("reports that no provider is configured, as an error", async () => {
    const h = makeHarness();
    const res = await h.call("nl_query", { request: "how many users are there" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not configured/i);
    expect(res.content[0].text).toMatch(/no NL->SQL provider is registered/i);
  });

  it("does not touch the database when unconfigured", async () => {
    const h = makeHarness();
    await h.call("nl_query", { request: "delete everything" });
    expect(h.pool.sent).toHaveLength(0);
  });

  it("says so in the tool description too", () => {
    const h = makeHarness();
    const def = toolDefinitions(h.config).find((t) => t.name === "nl_query")!;
    expect(def.description).toMatch(/NOT CONFIGURED/);
  });

  it("a registered provider's SQL goes through the same validator", async () => {
    const provider: NlToSqlProvider = {
      name: "stub",
      async translate() {
        return { sql: "DROP TABLE public.users", params: [] };
      },
    };
    const h = makeHarness({ tier: PermissionTier.READ_ONLY, nlProvider: provider });
    const res = await h.call("nl_query", { request: "remove the users table" });
    expect(res.isError).toBe(true);
    expect(h.pool.sent).toHaveLength(0);
  });

  it("a registered provider's read is executed and bounded", async () => {
    const provider: NlToSqlProvider = {
      name: "stub",
      async translate() {
        return { sql: "SELECT id FROM public.users", params: [], rationale: "counted users" };
      },
    };
    const h = makeHarness({ nlProvider: provider, env: { MAX_ROWS: "5" } });
    const res = parse(await h.call("nl_query", { request: "list users" }));
    expect(res.provider).toBe("stub");
    expect(res.rationale).toBe("counted users");
    expect(h.pool.queries[0].sql).toMatch(/AS mcp_page LIMIT/);
    expect(h.pool.queries[0].params).toEqual([6, 0]);
  });
});

describe("tool dispatch", () => {
  it("rejects an unknown tool", async () => {
    const h = makeHarness();
    const res = await h.call("drop_everything", {});
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Unknown tool/);
  });

  it("reports a schema violation instead of throwing", async () => {
    const h = makeHarness();
    const res = await h.call("query", { sql: 42 });
    expect(res.isError).toBe(true);
  });

  it("rejects an empty transaction", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE });
    const res = await h.call("transaction", { operations: [] });
    expect(res.isError).toBe(true);
  });

  it("advertises exactly the eight documented tools", () => {
    const h = makeHarness();
    expect(toolDefinitions(h.config).map((t) => t.name)).toEqual([
      "query",
      "nl_query",
      "schema_inspect",
      "list_tables",
      "describe_table",
      "explain",
      "transaction",
      "confirm_ddl",
    ]);
  });

  it("states the active tier and row cap in the query description", () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE, env: { MAX_ROWS: "42" } });
    const def = toolDefinitions(h.config).find((t) => t.name === "query")!;
    expect(def.description).toContain("READ_WRITE");
    expect(def.description).toContain("42");
  });

  it("schema_inspect without a table lists tables in the default schema", async () => {
    const h = makeHarness({ env: { DEFAULT_SCHEMA: "sales" } });
    h.pool.respond("information_schema.tables", [{ table_name: "orders" }]);
    const res = parse(await h.call("schema_inspect", {}));
    expect(res).toEqual({ schema: "sales", tables: ["orders"] });
    expect(h.pool.queries[0].params).toEqual(["sales"]);
  });

  it("schema_inspect with a table describes it", async () => {
    const h = makeHarness();
    h.pool.respond("information_schema.columns", [
      { column_name: "id", data_type: "integer", is_nullable: "NO", column_default: null },
    ]);
    h.pool.respond("pg_catalog.pg_index", []);
    h.pool.respond("pg_catalog.pg_constraint", []);
    const res = parse(await h.call("schema_inspect", { table: "users" }));
    expect(res.name).toBe("users");
    expect(res.columns).toEqual([
      { name: "id", type: "integer", nullable: false, default: null },
    ]);
  });

  it("an error result never leaks a stack trace", async () => {
    const h = makeHarness();
    const res = await h.call("query", { sql: "SELECT * FROM public.users" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).not.toMatch(/\bat \w+.*:\d+:\d+/);
    expect(res.content[0].text).toMatch(/^ValidationError: /);
  });
});
