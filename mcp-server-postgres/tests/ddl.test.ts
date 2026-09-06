/**
 * The two-phase DDL confirmation flow — the idea this repository already had
 * right. These tests pin the properties that make it worth having.
 */
import { PermissionTier } from "../src/types.js";
import { makeHarness, parse } from "./harness";

describe("phase one: preparing", () => {
  it("returns a token instead of executing", async () => {
    const h = makeHarness({ tier: PermissionTier.DDL_ALLOWED });
    const res = parse(await h.call("query", { sql: "CREATE TABLE public.t (id int)" }));
    expect(res.status).toBe("confirmation_required");
    expect(res.token).toBeTruthy();
    expect(res.sql).toBe("CREATE TABLE public.t (id int)");
    expect(h.pool.sent).toHaveLength(0);
  });

  it("refuses to prepare DDL the tier cannot run", async () => {
    const h = makeHarness({ tier: PermissionTier.READ_WRITE });
    const res = await h.call("query", { sql: "DROP TABLE public.t" });
    expect(res.isError).toBe(true);
    expect(h.gateway.pendingDDLCount()).toBe(0);
  });

  it("reports the expiry time to the caller", async () => {
    const h = makeHarness({ tier: PermissionTier.DDL_ALLOWED, env: { DDL_TOKEN_TTL_MS: "60000" } });
    const res = parse(await h.call("query", { sql: "CREATE TABLE public.t (id int)" }));
    expect(new Date(res.expires_at).getTime()).toBe(1_700_000_000_000 + 60_000);
  });

  it("caps the number of unconfirmed requests", async () => {
    const h = makeHarness({ tier: PermissionTier.DDL_ALLOWED, env: { MAX_PENDING_DDL: "2" } });
    await h.call("query", { sql: "CREATE TABLE public.a (id int)" });
    await h.call("query", { sql: "CREATE TABLE public.b (id int)" });
    const third = await h.call("query", { sql: "CREATE TABLE public.c (id int)" });
    expect(third.isError).toBe(true);
    expect(third.content[0].text).toMatch(/Too many unconfirmed DDL/i);
  });

  it("a token has real entropy when the default generator is used", () => {
    const { SqlGateway } = require("../src/gateway.js");
    const { loadConfig } = require("../src/config.js");
    const { SQLValidator } = require("../src/validation.js");
    const { memoryAuditSink } = require("../src/audit.js");
    const { FakePool } = require("./fake-pg");
    const config = loadConfig({
      DATABASE_URL: "postgresql://u:p@h:5432/d",
      PERMISSION_TIER: "DDL_ALLOWED",
    });
    const gateway = new SqlGateway({
      config,
      validator: new SQLValidator(config.permissionTier),
      primary: new FakePool(),
      audit: memoryAuditSink(),
    });
    const a = gateway.prepareDDL("CREATE TABLE public.t (id int)").token;
    const b = gateway.prepareDDL("CREATE TABLE public.u (id int)").token;
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(32);
  });
});

describe("phase two: confirming", () => {
  it("executes the exact statement that was prepared", async () => {
    const h = makeHarness({ tier: PermissionTier.DDL_ALLOWED });
    const prepared = parse(await h.call("query", { sql: "CREATE TABLE public.t (id int)" }));
    const res = parse(await h.call("confirm_ddl", { token: prepared.token }));
    expect(res.status).toBe("executed");
    expect(h.pool.sent).toEqual(["CREATE TABLE public.t (id int)"]);
  });

  it("rejects an unknown token", async () => {
    const h = makeHarness({ tier: PermissionTier.DDL_ALLOWED });
    const res = await h.call("confirm_ddl", { token: "not-a-token" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Invalid or expired/i);
    expect(h.pool.sent).toHaveLength(0);
  });

  it("a token is single-use", async () => {
    const h = makeHarness({ tier: PermissionTier.DDL_ALLOWED });
    const prepared = parse(await h.call("query", { sql: "CREATE TABLE public.t (id int)" }));
    await h.call("confirm_ddl", { token: prepared.token });
    const second = await h.call("confirm_ddl", { token: prepared.token });
    expect(second.isError).toBe(true);
    expect(h.pool.sent).toHaveLength(1);
  });

  it("a token is single-use even when the DDL itself fails", async () => {
    const h = makeHarness({ tier: PermissionTier.DDL_ALLOWED });
    h.pool.fail("CREATE TABLE", new Error("syntax error"));
    const prepared = parse(await h.call("query", { sql: "CREATE TABLE public.t (id int)" }));
    const first = await h.call("confirm_ddl", { token: prepared.token });
    expect(first.isError).toBe(true);
    const second = await h.call("confirm_ddl", { token: prepared.token });
    expect(second.content[0].text).toMatch(/Invalid or expired/i);
  });

  it("expires after the TTL", async () => {
    const h = makeHarness({ tier: PermissionTier.DDL_ALLOWED, env: { DDL_TOKEN_TTL_MS: "600000" } });
    const prepared = parse(await h.call("query", { sql: "CREATE TABLE public.t (id int)" }));
    h.advance(600_001);
    const res = await h.call("confirm_ddl", { token: prepared.token });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Invalid or expired/i);
    expect(h.pool.sent).toHaveLength(0);
  });

  it("is still valid one millisecond before the TTL", async () => {
    const h = makeHarness({ tier: PermissionTier.DDL_ALLOWED, env: { DDL_TOKEN_TTL_MS: "600000" } });
    const prepared = parse(await h.call("query", { sql: "CREATE TABLE public.t (id int)" }));
    h.advance(599_999);
    const res = await h.call("confirm_ddl", { token: prepared.token });
    expect(res.isError).toBeUndefined();
  });

  it("sweeps expired requests instead of leaking them", async () => {
    const h = makeHarness({ tier: PermissionTier.DDL_ALLOWED, env: { DDL_TOKEN_TTL_MS: "1000" } });
    await h.call("query", { sql: "CREATE TABLE public.a (id int)" });
    await h.call("query", { sql: "CREATE TABLE public.b (id int)" });
    expect(h.gateway.pendingDDLCount()).toBe(2);
    h.advance(1_001);
    expect(h.gateway.pendingDDLCount()).toBe(0);
  });

  it("re-validates against the current tier before executing", async () => {
    const h = makeHarness({ tier: PermissionTier.DDL_ALLOWED });
    const prepared = h.gateway.prepareDDL("CREATE TABLE public.t (id int)");
    // Swap in a validator with a lower tier, standing in for a redeploy or a
    // configuration reload between the two phases.
    (h.gateway as any).validator = new (require("../src/validation.js").SQLValidator)(
      PermissionTier.READ_ONLY
    );
    await expect(h.gateway.confirmDDL(prepared.token)).rejects.toThrow(/Insufficient Privileges/i);
    expect(h.pool.sent).toHaveLength(0);
  });

  it("does not execute a prepared statement that TRUNCATE would smuggle through", async () => {
    const h = makeHarness({ tier: PermissionTier.ADMIN });
    const res = await h.call("query", { sql: "TRUNCATE public.users" });
    expect(res.isError).toBe(true);
    expect(h.gateway.pendingDDLCount()).toBe(0);
  });
});
