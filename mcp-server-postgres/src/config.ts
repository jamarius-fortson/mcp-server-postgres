import { PermissionTier } from "./types.js";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface ServerConfig {
  databaseUrl: string;
  readReplicaUrl: string | null;
  defaultSchema: string;
  /** Hard upper bound on rows returned for one page, whatever the caller asks. */
  maxRows: number;
  permissionTier: PermissionTier;
  maskedColumns: string[];
  slowQueryThresholdMs: number;
  ddlTokenTtlMs: number;
  maxPendingDdl: number;
  poolMin: number;
  poolMax: number;
  statementTimeoutMs: number;
}

type Env = Record<string, string | undefined>;

/**
 * Parse and validate configuration.
 *
 * Every failure here is fatal by design. The previous version cast
 * `process.env.PERMISSION_TIER` straight to the enum, so a typo such as
 * `READONLY` matched none of the tier branches and disabled all of them —
 * the configuration failed open. Refusing to start is the safe answer.
 */
export function loadConfig(env: Env = process.env): ServerConfig {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new ConfigError("DATABASE_URL is required.");
  }

  // An unset or blank value falls back to the least privileged tier; anything
  // else must match a documented tier exactly (surrounding whitespace aside).
  const tierRaw = env.PERMISSION_TIER?.trim() || PermissionTier.READ_ONLY;
  const tiers = Object.values(PermissionTier) as string[];
  if (!tiers.includes(tierRaw)) {
    throw new ConfigError(
      `PERMISSION_TIER '${tierRaw}' is not recognised. Expected one of: ${tiers.join(", ")}.`
    );
  }

  const maxRows = int(env, "MAX_ROWS", 100, 1, 10_000);
  const poolMin = int(env, "DB_POOL_MIN", 2, 0, 1_000);
  const poolMax = int(env, "DB_POOL_MAX", 10, 1, 1_000);
  if (poolMax < poolMin) {
    throw new ConfigError(`DB_POOL_MAX (${poolMax}) must be >= DB_POOL_MIN (${poolMin}).`);
  }

  return {
    databaseUrl,
    readReplicaUrl: env.READ_REPLICA_URL?.trim() || null,
    defaultSchema: env.DEFAULT_SCHEMA?.trim() || "public",
    maxRows,
    permissionTier: tierRaw as PermissionTier,
    maskedColumns: (env.MASKED_COLUMNS ?? "")
      .split(",")
      .map((c) => c.trim())
      .filter((c) => c.length > 0),
    slowQueryThresholdMs: int(env, "SLOW_QUERY_THRESHOLD_MS", 500, 1, 3_600_000),
    ddlTokenTtlMs: int(env, "DDL_TOKEN_TTL_MS", 600_000, 1_000, 3_600_000),
    maxPendingDdl: int(env, "MAX_PENDING_DDL", 16, 1, 1_000),
    poolMin,
    poolMax,
    statementTimeoutMs: int(env, "STATEMENT_TIMEOUT_MS", 30_000, 0, 3_600_000),
  };
}

function int(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new ConfigError(`${key} must be an integer, got '${raw}'.`);
  }
  if (value < min || value > max) {
    throw new ConfigError(`${key} must be between ${min} and ${max}, got ${value}.`);
  }
  return value;
}
