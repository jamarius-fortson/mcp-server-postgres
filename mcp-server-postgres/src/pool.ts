import pg from "pg";
import { ServerConfig } from "./config.js";

const { Pool } = pg;

/**
 * Build the connection pools.
 *
 * `statement_timeout` is set as a connection option rather than by issuing a
 * SET before each statement: a per-statement round trip would undo the point of
 * making a read cost exactly one round trip.
 */
export function createPools(config: ServerConfig): {
  primary: pg.Pool;
  replica: pg.Pool | null;
} {
  const common: pg.PoolConfig = {
    min: config.poolMin,
    max: config.poolMax,
    ...(config.statementTimeoutMs > 0
      ? { options: `-c statement_timeout=${config.statementTimeoutMs}` }
      : {}),
  };

  return {
    primary: new Pool({ connectionString: config.databaseUrl, ...common }),
    replica: config.readReplicaUrl
      ? new Pool({ connectionString: config.readReplicaUrl, ...common })
      : null,
  };
}
