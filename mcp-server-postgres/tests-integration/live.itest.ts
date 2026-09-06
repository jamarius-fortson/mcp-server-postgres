/**
 * Integration tests against a real PostgreSQL.
 *
 * The unit suites prove that nothing unwanted is *sent* to the driver. These
 * prove the statements the server does send actually work — the catalog queries
 * behind describe_table in particular, which are the kind of SQL that type
 * checks perfectly and still fails at run time.
 *
 * Skipped entirely unless TEST_DATABASE_URL is set.
 */
import pg from "pg";
import { memoryAuditSink } from "../src/audit.js";
import { loadConfig } from "../src/config.js";
import { SqlGateway } from "../src/gateway.js";
import { createToolDispatcher } from "../src/tools.js";
import { PermissionTier } from "../src/types.js";
import { SQLValidator } from "../src/validation.js";

const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

const SCHEMA = "mcp_itest";

function build(tier: PermissionTier) {
  const config = loadConfig({
    DATABASE_URL: URL,
    PERMISSION_TIER: tier,
    DEFAULT_SCHEMA: SCHEMA,
    MAX_ROWS: "5",
  });
  const primary = new pg.Pool({ connectionString: URL, max: 4 });
  const audit = memoryAuditSink();
  const gateway = new SqlGateway({
    config,
    validator: new SQLValidator(tier),
    primary,
    audit,
  });
  return {
    gateway,
    audit,
    config,
    call: createToolDispatcher({ gateway, config }),
    close: () => primary.end(),
  };
}

maybe("against a live PostgreSQL", () => {
  let admin: pg.Pool;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: URL });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.query(`CREATE TABLE ${SCHEMA}.orgs (id int PRIMARY KEY, name text NOT NULL)`);
    await admin.query(`
      CREATE TABLE ${SCHEMA}.users (
        id int PRIMARY KEY,
        org_id int REFERENCES ${SCHEMA}.orgs(id),
        email text NOT NULL,
        ssn text
      )`);
    await admin.query(`CREATE INDEX users_org_email_idx ON ${SCHEMA}.users (org_id, email)`);
    await admin.query(`INSERT INTO ${SCHEMA}.orgs VALUES (1, 'acme')`);
    for (let i = 1; i <= 12; i++) {
      await admin.query(`INSERT INTO ${SCHEMA}.users VALUES ($1, 1, $2, $3)`, [
        i,
        `u${i}@acme.test`,
        `000-00-000${i % 10}`,
      ]);
    }
  });

  afterAll(async () => {
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  });

  describe("introspection SQL actually runs", () => {
    it("describe_table returns real index columns and foreign keys", async () => {
      const h = build(PermissionTier.READ_ONLY);
      try {
        const def = JSON.parse(
          (await h.call("describe_table", { schema: SCHEMA, table: "users" })).content[0].text
        );
        expect(def.columns.map((c: any) => c.name)).toEqual(["id", "org_id", "email", "ssn"]);
        expect(def.columns.find((c: any) => c.name === "email").nullable).toBe(false);

        const composite = def.indexes.find((i: any) => i.name === "users_org_email_idx");
        expect(composite.columns).toEqual(["org_id", "email"]);
        expect(def.indexes.find((i: any) => i.primary).columns).toEqual(["id"]);

        expect(def.foreign_keys).toHaveLength(1);
        expect(def.foreign_keys[0]).toMatchObject({
          columns: ["org_id"],
          referencedSchema: SCHEMA,
          referencedTable: "orgs",
          referencedColumns: ["id"],
        });
      } finally {
        await h.close();
      }
    });

    it("list_tables sees both tables", async () => {
      const h = build(PermissionTier.READ_ONLY);
      try {
        const res = JSON.parse((await h.call("list_tables", {})).content[0].text);
        expect(res.tables).toEqual(["orgs", "users"]);
      } finally {
        await h.close();
      }
    });
  });

  describe("pagination against real rows", () => {
    it("bounds a read to MAX_ROWS and reports has_more", async () => {
      const h = build(PermissionTier.READ_ONLY);
      try {
        const page1 = JSON.parse(
          (
            await h.call("query", {
              sql: `SELECT id FROM ${SCHEMA}.users ORDER BY id`,
              page_size: 5,
            })
          ).content[0].text
        );
        expect(page1.rows).toHaveLength(5);
        expect(page1.has_more).toBe(true);
        expect(page1.rows.map((r: any) => r.id)).toEqual([1, 2, 3, 4, 5]);

        const page3 = JSON.parse(
          (
            await h.call("query", {
              sql: `SELECT id FROM ${SCHEMA}.users ORDER BY id`,
              page: 3,
              page_size: 5,
            })
          ).content[0].text
        );
        expect(page3.rows.map((r: any) => r.id)).toEqual([11, 12]);
        expect(page3.has_more).toBe(false);
      } finally {
        await h.close();
      }
    });

    it("a caller's own LIMIT cannot exceed the server bound", async () => {
      const h = build(PermissionTier.READ_ONLY);
      try {
        const res = JSON.parse(
          (
            await h.call("query", {
              sql: `SELECT id FROM ${SCHEMA}.users ORDER BY id LIMIT 1000`,
            })
          ).content[0].text
        );
        expect(res.rows.length).toBeLessThanOrEqual(5);
      } finally {
        await h.close();
      }
    });

    it("include_total_count returns the true total", async () => {
      const h = build(PermissionTier.READ_ONLY);
      try {
        const res = JSON.parse(
          (
            await h.call("query", {
              sql: `SELECT id FROM ${SCHEMA}.users ORDER BY id`,
              include_total_count: true,
            })
          ).content[0].text
        );
        expect(res.total_count).toBe(12);
      } finally {
        await h.close();
      }
    });

    it("masks configured columns in real result rows", async () => {
      const config = loadConfig({
        DATABASE_URL: URL,
        PERMISSION_TIER: PermissionTier.READ_ONLY,
        MASKED_COLUMNS: "ssn",
      });
      const primary = new pg.Pool({ connectionString: URL });
      const gateway = new SqlGateway({
        config,
        validator: new SQLValidator(PermissionTier.READ_ONLY),
        primary,
        audit: memoryAuditSink(),
      });
      try {
        const res = await gateway.runQuery(`SELECT id, ssn FROM ${SCHEMA}.users ORDER BY id`, [], {
          pageSize: 2,
        });
        expect(res.rows[0].ssn).toBe("[REDACTED]");
      } finally {
        await primary.end();
      }
    });
  });

  describe("the bypasses that used to work do not", () => {
    it("READ_ONLY cannot create a schema by stacking statements", async () => {
      const h = build(PermissionTier.READ_ONLY);
      try {
        await admin.query("DROP SCHEMA IF EXISTS evil CASCADE");
        const res = await h.call("query", { sql: "SELECT 1 LIMIT 1; CREATE SCHEMA evil" });
        expect(res.isError).toBe(true);
        const check = await admin.query(
          "SELECT count(*)::int AS n FROM information_schema.schemata WHERE schema_name = 'evil'"
        );
        expect(check.rows[0].n).toBe(0);
      } finally {
        await h.close();
      }
    });

    it("READ_ONLY cannot drop a table through the transaction tool", async () => {
      const h = build(PermissionTier.READ_ONLY);
      try {
        const res = await h.call("transaction", {
          operations: [{ sql: `DROP TABLE ${SCHEMA}.users` }],
        });
        expect(res.isError).toBe(true);
        const check = await admin.query(
          "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'users'",
          [SCHEMA]
        );
        expect(check.rows[0].n).toBe(1);
      } finally {
        await h.close();
      }
    });

    it("READ_ONLY cannot delete rows through the explain tool", async () => {
      const h = build(PermissionTier.READ_ONLY);
      try {
        const res = await h.call("explain", {
          sql: `DELETE FROM ${SCHEMA}.users WHERE id = 1`,
          analyze: true,
        });
        expect(res.isError).toBe(true);
        const check = await admin.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.users`);
        expect(check.rows[0].n).toBe(12);
      } finally {
        await h.close();
      }
    });
  });

  describe("the flows that should work, do", () => {
    it("EXPLAIN returns a real plan", async () => {
      const h = build(PermissionTier.READ_ONLY);
      try {
        const res = JSON.parse(
          (await h.call("explain", { sql: `SELECT id FROM ${SCHEMA}.users` })).content[0].text
        );
        expect(res.plan[0].Plan["Node Type"]).toBeDefined();
      } finally {
        await h.close();
      }
    });

    it("a two-phase DDL round trip creates a table", async () => {
      const h = build(PermissionTier.DDL_ALLOWED);
      try {
        const prepared = JSON.parse(
          (await h.call("query", { sql: `CREATE TABLE ${SCHEMA}.made_by_ddl (id int)` }))
            .content[0].text
        );
        expect(prepared.status).toBe("confirmation_required");
        let check = await admin.query(
          "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'made_by_ddl'",
          [SCHEMA]
        );
        expect(check.rows[0].n).toBe(0);

        const done = await h.call("confirm_ddl", { token: prepared.token });
        expect(done.isError).toBeUndefined();
        check = await admin.query(
          "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'made_by_ddl'",
          [SCHEMA]
        );
        expect(check.rows[0].n).toBe(1);
      } finally {
        await h.close();
      }
    });

    it("a transaction commits and rolls back for real", async () => {
      const h = build(PermissionTier.READ_WRITE);
      try {
        const ok = await h.call("transaction", {
          operations: [
            { sql: `INSERT INTO ${SCHEMA}.orgs (id, name) VALUES ($1, $2)`, params: [2, "beta"] },
            { sql: `INSERT INTO ${SCHEMA}.orgs (id, name) VALUES ($1, $2)`, params: [3, "gamma"] },
          ],
        });
        expect(ok.isError).toBeUndefined();
        expect((await admin.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.orgs`)).rows[0].n).toBe(
          3
        );

        const bad = await h.call("transaction", {
          operations: [
            { sql: `INSERT INTO ${SCHEMA}.orgs (id, name) VALUES ($1, $2)`, params: [4, "delta"] },
            { sql: `INSERT INTO ${SCHEMA}.orgs (id, name) VALUES ($1, $2)`, params: [2, "dupe"] },
          ],
        });
        expect(bad.isError).toBe(true);
        expect((await admin.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.orgs`)).rows[0].n).toBe(
          3
        );
      } finally {
        await h.close();
      }
    });

    it("a statement timeout is applied from the pool options", async () => {
      const config = loadConfig({
        DATABASE_URL: URL,
        PERMISSION_TIER: PermissionTier.READ_ONLY,
        STATEMENT_TIMEOUT_MS: "250",
      });
      const { createPools } = require("../src/pool.js");
      const { primary } = createPools(config);
      try {
        const client = await primary.connect();
        const res = await client.query("SHOW statement_timeout");
        client.release();
        expect(res.rows[0].statement_timeout).toBe("250ms");
      } finally {
        await primary.end();
      }
    });
  });
});
