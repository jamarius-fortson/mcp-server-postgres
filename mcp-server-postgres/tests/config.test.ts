import { ConfigError, loadConfig } from "../src/config.js";
import { PermissionTier } from "../src/types.js";

const base = { DATABASE_URL: "postgresql://u:p@localhost:5432/db" };

describe("configuration fails closed", () => {
  it("requires DATABASE_URL", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({ DATABASE_URL: "  " })).toThrow(/DATABASE_URL is required/);
  });

  it("defaults to the least privileged tier", () => {
    expect(loadConfig(base).permissionTier).toBe(PermissionTier.READ_ONLY);
  });

  it.each(["READONLY", "read_only", "SUPERUSER", "ADMIN;", "READ ONLY"])(
    "refuses the unrecognised tier %p",
    (tier) => {
      expect(() => loadConfig({ ...base, PERMISSION_TIER: tier })).toThrow(/not recognised/i);
    }
  );

  it("tolerates surrounding whitespace but nothing else", () => {
    expect(loadConfig({ ...base, PERMISSION_TIER: " ADMIN " }).permissionTier).toBe(
      PermissionTier.ADMIN
    );
  });

  it("treats a blank tier as unset and falls back to READ_ONLY", () => {
    expect(loadConfig({ ...base, PERMISSION_TIER: "  " }).permissionTier).toBe(
      PermissionTier.READ_ONLY
    );
  });

  it("accepts each documented tier", () => {
    for (const tier of Object.values(PermissionTier)) {
      expect(loadConfig({ ...base, PERMISSION_TIER: tier }).permissionTier).toBe(tier);
    }
  });

  it("rejects a non-numeric MAX_ROWS instead of silently using NaN", () => {
    expect(() => loadConfig({ ...base, MAX_ROWS: "lots" })).toThrow(/must be an integer/);
  });

  it("rejects an out-of-range MAX_ROWS", () => {
    expect(() => loadConfig({ ...base, MAX_ROWS: "0" })).toThrow(/between 1 and 10000/);
    expect(() => loadConfig({ ...base, MAX_ROWS: "10001" })).toThrow(/between 1 and 10000/);
  });

  it("rejects a pool max below the pool min", () => {
    expect(() => loadConfig({ ...base, DB_POOL_MIN: "10", DB_POOL_MAX: "2" })).toThrow(
      /must be >= DB_POOL_MIN/
    );
  });

  it("drops empty entries from MASKED_COLUMNS", () => {
    expect(loadConfig({ ...base, MASKED_COLUMNS: " ssn , ,password_hash " }).maskedColumns).toEqual([
      "ssn",
      "password_hash",
    ]);
    expect(loadConfig({ ...base }).maskedColumns).toEqual([]);
  });

  it("treats an empty READ_REPLICA_URL as absent", () => {
    expect(loadConfig({ ...base, READ_REPLICA_URL: "" }).readReplicaUrl).toBeNull();
  });

  it("uses the documented defaults", () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({
      defaultSchema: "public",
      maxRows: 100,
      slowQueryThresholdMs: 500,
      ddlTokenTtlMs: 600_000,
      poolMin: 2,
      poolMax: 10,
    });
  });
});
