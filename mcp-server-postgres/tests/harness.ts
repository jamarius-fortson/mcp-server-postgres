import { memoryAuditSink } from "../src/audit.js";
import { loadConfig, ServerConfig } from "../src/config.js";
import { SqlGateway } from "../src/gateway.js";
import { createToolDispatcher, ToolResult } from "../src/tools.js";
import { NlToSqlProvider } from "../src/nl.js";
import { SQLValidator } from "../src/validation.js";
import { PermissionTier } from "../src/types.js";
import { FakePool } from "./fake-pg";

export interface Harness {
  gateway: SqlGateway;
  pool: FakePool;
  replica: FakePool;
  audit: ReturnType<typeof memoryAuditSink>;
  config: ServerConfig;
  call: (name: string, args: unknown) => Promise<ToolResult>;
  /** Advance the injected clock. */
  advance: (ms: number) => void;
}

export interface HarnessOptions {
  tier?: PermissionTier | string;
  env?: Record<string, string>;
  nlProvider?: NlToSqlProvider | null;
  withReplica?: boolean;
}

export function makeHarness(opts: HarnessOptions = {}): Harness {
  const config = loadConfig({
    DATABASE_URL: "postgresql://user:pw@localhost:5432/db",
    PERMISSION_TIER: (opts.tier as string) ?? PermissionTier.READ_ONLY,
    ...(opts.withReplica ? { READ_REPLICA_URL: "postgresql://user:pw@replica:5432/db" } : {}),
    ...opts.env,
  });

  const pool = new FakePool();
  const replica = new FakePool();
  const audit = memoryAuditSink();
  let clock = 1_700_000_000_000;

  const gateway = new SqlGateway({
    config,
    validator: new SQLValidator(config.permissionTier),
    primary: pool,
    replica: opts.withReplica ? replica : null,
    audit,
    now: () => clock,
    newToken: (() => {
      let n = 0;
      return () => `token-${++n}-aaaaaaaaaaaaaaaaaaaaaaaa`;
    })(),
  });

  const call = createToolDispatcher({ gateway, config, nlProvider: opts.nlProvider ?? null });

  return {
    gateway,
    pool,
    replica,
    audit,
    config,
    call,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

/** Everything the driver received, as one searchable string. */
export function sentSql(pool: FakePool): string {
  return pool.sent.join(" | ");
}

export function parse(result: ToolResult): any {
  return JSON.parse(result.content[0].text);
}
