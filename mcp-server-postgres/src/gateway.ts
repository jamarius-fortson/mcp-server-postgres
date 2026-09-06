import { randomUUID, randomBytes, timingSafeEqual } from "node:crypto";
import { AuditSink } from "./audit.js";
import { ServerConfig } from "./config.js";
import { INTERNAL_SQL, INTERNAL_TABLES } from "./internal-sql.js";
import {
  AuditOperation,
  ColumnDefinition,
  ForeignKeyDefinition,
  IndexDefinition,
  QueryResponse,
  TableDefinition,
} from "./types.js";
import { assertValidated, SQLValidator, ValidatedStatement, ValidationError } from "./validation.js";

/** Structural subset of `pg` used here, so tests can supply a fake. */
export interface QueryResultLike {
  rows: any[];
  rowCount?: number | null;
  command?: string;
}
export interface ClientLike {
  query(sql: string, params?: any[]): Promise<QueryResultLike>;
  release(err?: any): void;
}
export interface PoolLike {
  connect(): Promise<ClientLike>;
  end(): Promise<void>;
}

export interface GatewayDeps {
  config: ServerConfig;
  validator: SQLValidator;
  primary: PoolLike;
  replica?: PoolLike | null;
  audit: AuditSink;
  /** Injectable clock, so TTL behaviour is testable without waiting. */
  now?: () => number;
  /** Injectable token source, for deterministic tests. */
  newToken?: () => string;
}

export interface QueryOptions {
  page?: number;
  pageSize?: number;
  includeTotalCount?: boolean;
}

export interface PendingDDL {
  token: string;
  sql: string;
  params: readonly unknown[];
  expiresAt: number;
}

export class GatewayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayError";
  }
}

/**
 * The capability-tiered SQL gateway.
 *
 * Every public method turns its input into a `ValidatedStatement` first and
 * then hands it to `#dispatch`, which is the only function in the codebase that
 * calls the PostgreSQL driver. `#dispatch` re-checks the brand at run time and
 * writes the audit record. There is no method that takes a raw string and
 * executes it, so a tool handler cannot forget to validate: it has nothing to
 * forget with.
 */
export class SqlGateway {
  readonly sessionId: string;
  private readonly config: ServerConfig;
  private readonly validator: SQLValidator;
  private readonly primary: PoolLike;
  private readonly replica: PoolLike | null;
  private readonly audit: AuditSink;
  private readonly now: () => number;
  private readonly newToken: () => string;
  private readonly pendingDDL = new Map<string, PendingDDL>();

  constructor(deps: GatewayDeps) {
    this.config = deps.config;
    this.validator = deps.validator;
    this.primary = deps.primary;
    this.replica = deps.replica ?? null;
    this.audit = deps.audit;
    this.now = deps.now ?? Date.now;
    this.newToken = deps.newToken ?? (() => randomBytes(24).toString("base64url"));
    this.sessionId = randomUUID();
  }

  // ------------------------------------------------------------- the tools --

  /**
   * Execute one client statement. Reads are always wrapped in a bounded
   * subquery, so a result set cannot be unbounded regardless of what the caller
   * wrote — including when the caller's own text happens to contain the word
   * LIMIT.
   */
  async runQuery(
    sql: string,
    params: readonly unknown[] = [],
    opts: QueryOptions = {}
  ): Promise<QueryResponse> {
    const stmt = this.validator.validate(sql, params);
    if (stmt.kind === "DDL") {
      throw new GatewayError(
        "DDL statements must go through the two-phase confirmation flow; call submit()."
      );
    }
    return this.executeValidated(stmt, opts);
  }

  /**
   * The `query` tool's entry point. One validation decides everything: a DDL
   * statement is parked behind a confirmation token, anything else executes.
   * Routing on the validator's own classification is what stops a disguised
   * DDL (a leading comment, say) from slipping past a textual check in the
   * tool layer and executing immediately.
   */
  async submit(
    sql: string,
    params: readonly unknown[] = [],
    opts: QueryOptions = {}
  ): Promise<
    { kind: "result"; result: QueryResponse } | { kind: "confirmation_required"; pending: PendingDDL }
  > {
    const stmt = this.validator.validate(sql, params);
    if (stmt.kind === "DDL") {
      return { kind: "confirmation_required", pending: this.registerDDL(stmt) };
    }
    return { kind: "result", result: await this.executeValidated(stmt, opts) };
  }

  private async executeValidated(
    stmt: ValidatedStatement,
    opts: QueryOptions = {}
  ): Promise<QueryResponse> {
    const page = Math.max(1, Math.trunc(opts.page ?? 1));
    const pageSize = Math.min(
      Math.max(1, Math.trunc(opts.pageSize ?? this.config.maxRows)),
      this.config.maxRows
    );
    const offset = (page - 1) * pageSize;
    const warnings: string[] = [];
    const started = this.now();

    let rows: any[];
    let hasMore = false;
    let totalCount: number | null = null;
    let affectedRows: number | null = null;

    if (stmt.kind === "READ") {
      const n = stmt.params.length;
      // Fetch one extra row: that answers "is there a next page?" without a
      // second, unbounded COUNT(*) over the user's query.
      const paged = `SELECT * FROM (${stmt.sql}) AS mcp_page LIMIT $${n + 1} OFFSET $${n + 2}`;
      const result = await this.dispatch(stmt, {
        operation: "QUERY",
        sql: paged,
        params: [...stmt.params, pageSize + 1, offset],
      });
      rows = result.rows;
      hasMore = rows.length > pageSize;
      if (hasMore) rows = rows.slice(0, pageSize);

      if (opts.includeTotalCount) {
        const countSql = `SELECT count(*) AS mcp_total FROM (${stmt.sql}) AS mcp_count`;
        const countResult = await this.dispatch(stmt, {
          operation: "QUERY",
          sql: countSql,
          params: [...stmt.params],
        });
        totalCount = Number(countResult.rows[0]?.mcp_total ?? 0);
        warnings.push(
          "include_total_count ran a second full scan of the query to compute an exact total."
        );
      }
      if (!stmt.hasOrderBy && (hasMore || page > 1)) {
        warnings.push(
          "Paginated read has no top-level ORDER BY; page boundaries are not stable between calls."
        );
      }
    } else {
      const result = await this.dispatch(stmt, {
        operation: stmt.kind === "DDL" ? "DDL" : "MUTATION",
        sql: stmt.sql,
        params: [...stmt.params],
      });
      rows = result.rows ?? [];
      // For a write, "rows" is only what RETURNING produced; the number of rows
      // actually changed is a separate figure and is reported as such.
      affectedRows = result.rowCount ?? rows.length;
    }

    const executionMs = this.now() - started;
    if (executionMs > this.config.slowQueryThresholdMs) {
      warnings.push(`Performance Threshold Exceeded: ${executionMs.toFixed(2)}ms`);
    }

    return {
      sql: stmt.sql,
      parameters: [...stmt.params],
      rows,
      row_count: rows.length,
      total_count: totalCount,
      affected_rows: affectedRows,
      page,
      page_size: pageSize,
      has_more: hasMore,
      execution_ms: executionMs,
      warnings,
    };
  }

  /**
   * EXPLAIN a client statement. The statement is validated exactly as if it
   * were being run, because with ANALYZE it is: EXPLAIN ANALYZE executes.
   */
  async runExplain(sql: string, params: readonly unknown[] = [], analyze = false): Promise<any> {
    const stmt = this.validator.validate(sql, params);
    if (analyze && stmt.kind !== "READ") {
      throw new GatewayError(
        `EXPLAIN ANALYZE executes the statement, so it is refused for ${stmt.kind} statements. Re-run without analyze.`
      );
    }
    const prefix = analyze ? "EXPLAIN (ANALYZE, FORMAT JSON)" : "EXPLAIN (FORMAT JSON)";
    const result = await this.dispatch(stmt, {
      operation: "EXPLAIN",
      sql: `${prefix} ${stmt.sql}`,
      params: [...stmt.params],
      mask: false,
    });
    const plan = result.rows[0];
    return plan ? Object.values(plan)[0] : null;
  }

  /**
   * Execute several client statements atomically. Every one of them is
   * validated before BEGIN is issued, so a rejected statement means nothing at
   * all was sent to the database.
   */
  async runTransaction(
    operations: readonly { sql: string; params?: readonly unknown[] }[]
  ): Promise<{ rows: any[]; row_count: number }[]> {
    const statements = operations.map((op) => this.validator.validate(op.sql, op.params ?? []));
    const client = await this.primary.connect();
    const results: { rows: any[]; row_count: number }[] = [];
    try {
      await this.dispatch(this.internal("TX_BEGIN"), {
        operation: "TRANSACTION",
        sql: INTERNAL_SQL.TX_BEGIN,
        params: [],
        client,
      });
      for (const stmt of statements) {
        const bounded =
          stmt.kind === "READ"
            ? `SELECT * FROM (${stmt.sql}) AS mcp_page LIMIT $${stmt.params.length + 1}`
            : stmt.sql;
        const params =
          stmt.kind === "READ" ? [...stmt.params, this.config.maxRows] : [...stmt.params];
        const res = await this.dispatch(stmt, {
          operation: "TRANSACTION",
          sql: bounded,
          params,
          client,
        });
        results.push({ rows: res.rows ?? [], row_count: res.rowCount ?? (res.rows?.length ?? 0) });
      }
      await this.dispatch(this.internal("TX_COMMIT"), {
        operation: "TRANSACTION",
        sql: INTERNAL_SQL.TX_COMMIT,
        params: [],
        client,
      });
      return results;
    } catch (error) {
      await this.dispatch(this.internal("TX_ROLLBACK"), {
        operation: "TRANSACTION",
        sql: INTERNAL_SQL.TX_ROLLBACK,
        params: [],
        client,
      }).catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  // ------------------------------------------------------- introspection ----

  async listTables(schema: string): Promise<string[]> {
    const result = await this.dispatch(this.internal("LIST_TABLES", [schema]), {
      operation: "SCHEMA_INSPECTION",
      sql: INTERNAL_SQL.LIST_TABLES,
      params: [schema],
    });
    return result.rows.map((r: any) => r.table_name);
  }

  async listSchemas(): Promise<string[]> {
    const result = await this.dispatch(this.internal("LIST_SCHEMAS"), {
      operation: "SCHEMA_INSPECTION",
      sql: INTERNAL_SQL.LIST_SCHEMAS,
      params: [],
    });
    return result.rows.map((r: any) => r.schema_name);
  }

  async describeTable(schema: string, table: string): Promise<TableDefinition> {
    const args = [schema, table];
    const [cols, idx, fks] = await Promise.all([
      this.dispatch(this.internal("COLUMNS", args), {
        operation: "SCHEMA_INSPECTION",
        sql: INTERNAL_SQL.COLUMNS,
        params: args,
      }),
      this.dispatch(this.internal("INDEXES", args), {
        operation: "SCHEMA_INSPECTION",
        sql: INTERNAL_SQL.INDEXES,
        params: args,
      }),
      this.dispatch(this.internal("FOREIGN_KEYS", args), {
        operation: "SCHEMA_INSPECTION",
        sql: INTERNAL_SQL.FOREIGN_KEYS,
        params: args,
      }),
    ]);

    const columns: ColumnDefinition[] = cols.rows.map((c: any) => ({
      name: c.column_name,
      type: c.data_type,
      nullable: c.is_nullable === "YES",
      default: c.column_default ?? null,
    }));

    const indexes = new Map<string, IndexDefinition>();
    for (const row of idx.rows) {
      const existing: IndexDefinition = indexes.get(row.index_name) ?? {
        name: row.index_name,
        columns: [],
        unique: Boolean(row.is_unique),
        primary: Boolean(row.is_primary),
      };
      // A NULL attname means an expression index member; keep the position.
      existing.columns.push(row.column_name ?? "(expression)");
      indexes.set(row.index_name, existing);
    }

    const foreignKeys = new Map<string, ForeignKeyDefinition>();
    for (const row of fks.rows) {
      const existing: ForeignKeyDefinition = foreignKeys.get(row.constraint_name) ?? {
        name: row.constraint_name,
        columns: [],
        referencedSchema: row.referenced_schema,
        referencedTable: row.referenced_table,
        referencedColumns: [],
      };
      existing.columns.push(row.column_name);
      existing.referencedColumns.push(row.referenced_column);
      foreignKeys.set(row.constraint_name, existing);
    }

    return {
      schema,
      name: table,
      columns,
      indexes: [...indexes.values()],
      foreign_keys: [...foreignKeys.values()],
    };
  }

  // ------------------------------------------------------------------ DDL ---

  /**
   * Phase one of the two-phase DDL flow: validate now, remember the exact
   * statement, hand back a single-use token.
   */
  prepareDDL(sql: string, params: readonly unknown[] = []): PendingDDL {
    const stmt = this.validator.validate(sql, params);
    if (stmt.kind !== "DDL") {
      throw new GatewayError("prepareDDL expects a DDL statement.");
    }
    return this.registerDDL(stmt);
  }

  private registerDDL(stmt: ValidatedStatement): PendingDDL {
    this.sweepExpiredDDL();
    if (this.pendingDDL.size >= this.config.maxPendingDdl) {
      throw new GatewayError(
        `Too many unconfirmed DDL requests (${this.pendingDDL.size}). Confirm or let them expire.`
      );
    }
    const pending: PendingDDL = {
      token: this.newToken(),
      sql: stmt.sql,
      params: [...stmt.params],
      expiresAt: this.now() + this.config.ddlTokenTtlMs,
    };
    this.pendingDDL.set(pending.token, pending);
    return pending;
  }

  /**
   * Phase two. The token is consumed before execution, so it is single-use even
   * if the DDL itself fails, and the statement is re-validated against the
   * current tier before it runs.
   */
  async confirmDDL(token: string): Promise<{ sql: string; rowCount: number | null }> {
    this.sweepExpiredDDL();
    const pending = this.findPending(token);
    if (!pending) {
      throw new GatewayError("Invalid or expired DDL confirmation token.");
    }
    this.pendingDDL.delete(pending.token);

    const stmt = this.validator.validate(pending.sql, pending.params);
    if (stmt.kind !== "DDL") {
      throw new GatewayError("Stored statement is no longer a DDL statement; refusing to run it.");
    }
    const result = await this.dispatch(stmt, {
      operation: "DDL",
      sql: stmt.sql,
      params: [...stmt.params],
    });
    return { sql: stmt.sql, rowCount: result.rowCount ?? null };
  }

  pendingDDLCount(): number {
    this.sweepExpiredDDL();
    return this.pendingDDL.size;
  }

  private findPending(token: string): PendingDDL | undefined {
    // Constant-time comparison against each candidate: token equality is an
    // authorisation decision.
    const supplied = Buffer.from(String(token));
    for (const pending of this.pendingDDL.values()) {
      const candidate = Buffer.from(pending.token);
      if (candidate.length !== supplied.length) continue;
      if (timingSafeEqual(candidate, supplied)) return pending;
    }
    return undefined;
  }

  private sweepExpiredDDL(): void {
    const now = this.now();
    for (const [token, pending] of this.pendingDDL) {
      if (pending.expiresAt <= now) this.pendingDDL.delete(token);
    }
  }

  async close(): Promise<void> {
    await this.primary.end();
    if (this.replica) await this.replica.end();
  }

  // ------------------------------------------------------------ choke point --

  private internal(
    name: keyof typeof INTERNAL_SQL,
    params: readonly unknown[] = []
  ): ValidatedStatement {
    return this.validator.trustInternal(INTERNAL_SQL[name], params, INTERNAL_TABLES[name]);
  }

  /**
   * THE ONLY PLACE THIS PROCESS TALKS TO POSTGRESQL.
   *
   * `executionSql` may differ from `stmt.sql` — pagination wraps it, EXPLAIN
   * prefixes it — but it is always derived from a statement that the validator
   * produced. Anything that is not a `ValidatedStatement` is rejected here even
   * if the type checker was bypassed.
   */
  private async dispatch(
    stmt: ValidatedStatement,
    opts: {
      operation: AuditOperation;
      sql: string;
      params: unknown[];
      client?: ClientLike;
      mask?: boolean;
    }
  ): Promise<QueryResultLike> {
    assertValidated(stmt);

    const started = this.now();
    const borrowed = opts.client === undefined;
    const pool = borrowed && stmt.kind === "READ" && this.replica ? this.replica : this.primary;
    const client = opts.client ?? (await pool.connect());

    try {
      const result = await client.query(opts.sql, opts.params as any[]);
      const rows =
        opts.mask === false ? (result.rows ?? []) : this.maskRows(result.rows ?? []);
      this.emit(stmt, opts.operation, result.rowCount ?? rows.length, this.now() - started);
      return { ...result, rows };
    } catch (error: any) {
      this.emit(stmt, opts.operation, null, this.now() - started, error?.message ?? String(error));
      throw error;
    } finally {
      if (borrowed) client.release();
    }
  }

  private maskRows(rows: any[]): any[] {
    if (this.config.maskedColumns.length === 0) return rows;
    return rows.map((row) => {
      if (row === null || typeof row !== "object") return row;
      let copy: any = null;
      for (const col of this.config.maskedColumns) {
        if (Object.prototype.hasOwnProperty.call(row, col)) {
          copy = copy ?? { ...row };
          copy[col] = "[REDACTED]";
        }
      }
      return copy ?? row;
    });
  }

  private emit(
    stmt: ValidatedStatement,
    operation: AuditOperation,
    rowCount: number | null,
    executionMs: number,
    error?: string
  ): void {
    this.audit({
      timestamp: new Date(this.now()).toISOString(),
      session_id: this.sessionId,
      operation_type: operation,
      provenance: stmt.provenance,
      permission_tier: this.config.permissionTier,
      affected_tables: stmt.tableNames,
      row_count: rowCount,
      execution_ms: executionMs,
      agent_identity: "mcp-server-postgres",
      outcome: error ? "ERROR" : "SUCCESS",
      ...(error ? { error } : {}),
    });
  }
}

export { ValidationError };
