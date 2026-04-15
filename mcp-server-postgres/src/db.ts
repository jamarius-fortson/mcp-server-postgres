import pg from "pg";
import { PermissionTier, QueryResponse, TableDefinition, ColumnDefinition, IndexDefinition, ForeignKeyDefinition } from "./types.js";
import { v4 as uuidv4 } from "uuid";
import pino from "pino";

const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  formatters: {
    level: (label) => ({ level: label.toUpperCase() }),
  },
});

const { Pool } = pg;

interface DDLRequest {
  sql: string;
  token: string;
  expires: number;
}

export class Database {
  private primaryPool: pg.Pool;
  private replicaPool: pg.Pool | null = null;
  private pendingDDL: Map<string, DDLRequest> = new Map();
  private config: {
    defaultSchema: string;
    maxRows: number;
    permissionTier: PermissionTier;
    maskedColumns: string[];
    auditLogPath: string;
    slowQueryThresholdMs: number;
  };

  constructor() {
    this.primaryPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      min: parseInt(process.env.DB_POOL_MIN || "2"),
      max: parseInt(process.env.DB_POOL_MAX || "10"),
    });

    if (process.env.READ_REPLICA_URL) {
      this.replicaPool = new Pool({
        connectionString: process.env.READ_REPLICA_URL,
        min: parseInt(process.env.DB_POOL_MIN || "2"),
        max: parseInt(process.env.DB_POOL_MAX || "10"),
      });
    }

    this.config = {
      defaultSchema: process.env.DEFAULT_SCHEMA || "public",
      maxRows: parseInt(process.env.MAX_ROWS || "100"),
      permissionTier: (process.env.PERMISSION_TIER as PermissionTier) || PermissionTier.READ_ONLY,
      maskedColumns: (process.env.MASKED_COLUMNS || "").split(",").map((c: string) => c.trim()),
      auditLogPath: (process.env.AUDIT_LOG_PATH as string) || "./audit.json",
      slowQueryThresholdMs: parseInt(process.env.SLOW_QUERY_THRESHOLD_MS || "500"),
    };
  }

  async query(sql: string, params: any[] = [], page: number = 1, pageSize: number = 100): Promise<QueryResponse> {
    const start = performance.now();
    const isRead = this.isReadQuery(sql);
    const pool = (isRead && this.replicaPool) ? this.replicaPool : this.primaryPool;
    const client = await pool.connect();

    try {
      // 1. Safety Check: LIMIT wrapping to preserve query integrity
      let executionSql = sql;
      if (isRead && !upperContains(sql, "LIMIT")) {
        executionSql = `SELECT * FROM (${sql}) AS user_query LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
      }

      // 2. Explain Plan (Required by Standard #4)
      let explainPlan = {};
      try {
        const explainResult = await client.query(`EXPLAIN (FORMAT JSON) ${executionSql}`, params);
        explainPlan = explainResult.rows[0];
      } catch (e) {
        logger.warn({ err: e, sql }, "EXPLAIN failed for query");
      }

      // 3. Execution
      const result = await client.query(executionSql, params);
      const rows = result.rows.map((row: any) => this.maskRow(row));

      // 4. Total Count (Required by Standard #5)
      let totalCount: number | null = null;
      if (isRead) {
        const countSql = `SELECT COUNT(*) FROM (${sql}) AS count_query`;
        const countRes = await client.query(countSql, params);
        totalCount = parseInt(countRes.rows[0].count);
      }

      const end = performance.now();
      const executionMs = end - start;

      const response: QueryResponse = {
        sql: executionSql,
        parameters: params,
        rows,
        row_count: rows.length,
        total_count: totalCount,
        page,
        page_size: pageSize,
        has_more: totalCount ? (page * pageSize) < totalCount : rows.length === pageSize,
        explain_plan: explainPlan,
        execution_ms: executionMs,
        warnings: executionMs > this.config.slowQueryThresholdMs ? [`Performance Threshold Exceeded: ${executionMs.toFixed(2)}ms`] : [],
      };

      await this.logAudit("QUERY", this.extractTables(sql), rows.length, executionMs);
      return response;
    } finally {
      client.release();
    }
  }

  async listTables(schema: string = this.config.defaultSchema): Promise<string[]> {
    const result = await this.primaryPool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
      [schema]
    );
    return result.rows.map((r: any) => r.table_name);
  }

  async describeTable(schema: string, table: string): Promise<TableDefinition> {
    const columnsResult = await this.primaryPool.query(
      `SELECT column_name, data_type, is_nullable, column_default 
       FROM information_schema.columns 
       WHERE table_schema = $1 AND table_name = $2
       ORDER BY ordinal_position`,
      [schema, table]
    );

    const columns: ColumnDefinition[] = columnsResult.rows.map((c: any) => ({
      name: c.column_name,
      type: c.data_type,
      nullable: c.is_nullable === "YES",
      default: c.column_default,
    }));

    const indexesResult = await this.primaryPool.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2`,
      [schema, table]
    );

    return {
      name: table,
      columns,
      indexes: indexesResult.rows.map((idx: any) => ({ name: idx.indexname, columns: [], unique: idx.indexdef.includes('UNIQUE') })),
      foreign_keys: [],
    };
  }

  async executeTransaction(operations: { sql: string; params: any[] }[]): Promise<any> {
    const client = await this.primaryPool.connect();
    try {
      await client.query("BEGIN");
      const results = [];
      for (const op of operations) {
        const res = await client.query(op.sql, op.params);
        results.push(res.rows);
      }
      await client.query("COMMIT");
      return results;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  generateDDLToken(sql: string): string {
    const token = uuidv4().slice(0, 8).toUpperCase();
    this.pendingDDL.set(token, {
      sql,
      token,
      expires: Date.now() + 600000,
    });
    return token;
  }

  async confirmDDL(token: string): Promise<string> {
    const request = this.pendingDDL.get(token);
    if (!request || request.expires < Date.now()) {
      throw new Error("Invalid or expired DDL confirmation token.");
    }
    const client = await this.primaryPool.connect();
    try {
      await client.query(request.sql);
      this.pendingDDL.delete(token);
      return `DDL execution successful.`;
    } finally {
      client.release();
    }
  }

  private isReadQuery(sql: string): boolean {
    const clean = sql.trim().toUpperCase();
    return clean.startsWith("SELECT") || (clean.startsWith("WITH") && /\bSELECT\b/.test(clean));
  }

  private maskRow(row: any): any {
    const masked = { ...row };
    for (const col of this.config.maskedColumns) {
      if (col in masked) masked[col] = "[REDACTED]";
    }
    return masked;
  }

  private extractTables(sql: string): string[] {
    const matches = sql.match(/(?:FROM|JOIN|UPDATE|INTO|TABLE)\s+([a-zA-Z0-9_\.]+)/gi);
    return matches ? matches.map(m => m.split(/\s+/)[1]) : [];
  }

  private async logAudit(operation: string, tables: string[], rowCount: number, ms: number, error?: string) {
    logger.info({
      module: "audit",
      timestamp: new Date().toISOString(),
      session_id: "default",
      operation_type: operation,
      affected_tables: tables,
      row_count: rowCount,
      execution_ms: ms,
      agent_identity: "mcp-server-postgres",
      error,
    });
  }

  public getConfig() {
    return this.config;
  }
}

function upperContains(str: string, word: string) {
  return str.toUpperCase().includes(word);
}
