import { z } from "zod";

export enum PermissionTier {
  READ_ONLY = "READ_ONLY",
  READ_WRITE = "READ_WRITE",
  DDL_ALLOWED = "DDL_ALLOWED",
  ADMIN = "ADMIN",
}

export const QueryResponseSchema = z.object({
  sql: z.string(),
  parameters: z.array(z.any()),
  rows: z.array(z.record(z.any())),
  row_count: z.number().int(),
  /** Exact total for the underlying read; null unless include_total_count. */
  total_count: z.number().int().nullable(),
  /** Rows the statement changed. Null for reads. */
  affected_rows: z.number().int().nullable(),
  page: z.number().int(),
  page_size: z.number().int(),
  has_more: z.boolean(),
  execution_ms: z.number(),
  warnings: z.array(z.string()),
});

export type QueryResponse = z.infer<typeof QueryResponseSchema>;

export interface SchemaInfo {
  schema: string;
  tables: string[];
}

export interface TableDefinition {
  schema: string;
  name: string;
  columns: ColumnDefinition[];
  indexes: IndexDefinition[];
  foreign_keys: ForeignKeyDefinition[];
}

export interface ColumnDefinition {
  name: string;
  type: string;
  nullable: boolean;
  default?: string | null;
}

export interface IndexDefinition {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
}

export interface ForeignKeyDefinition {
  name: string;
  columns: string[];
  referencedSchema: string;
  referencedTable: string;
  referencedColumns: string[];
}

/**
 * One audit record per statement that reaches PostgreSQL. The operation types
 * are the ones the server can actually emit; the previous union listed
 * AGGREGATE and REPORT, which nothing ever produced, and omitted the
 * transaction and DDL paths, which produced nothing at all.
 */
export type AuditOperation =
  | "QUERY"
  | "MUTATION"
  | "TRANSACTION"
  | "DDL"
  | "EXPLAIN"
  | "SCHEMA_INSPECTION";

export interface AuditLogEntry {
  timestamp: string;
  session_id: string;
  operation_type: AuditOperation;
  /** "client" for caller-supplied SQL, "internal" for the server's own. */
  provenance: "client" | "internal";
  permission_tier: PermissionTier;
  affected_tables: string[];
  row_count: number | null;
  execution_ms: number;
  agent_identity: string;
  outcome: "SUCCESS" | "ERROR";
  error?: string;
}

export const QueryArgsSchema = z.object({
  sql: z.string(),
  params: z.array(z.any()).optional().default([]),
  page: z.number().int().min(1).optional().default(1),
  page_size: z.number().int().min(1).max(1000).optional().default(100),
  /**
   * Opt-in. Computing an exact total requires a second full scan of the user
   * query; it is not worth paying for on every read.
   */
  include_total_count: z.boolean().optional().default(false),
});

export const NLQueryArgsSchema = z.object({
  request: z.string(),
  context: z.record(z.any()).optional().default({}),
});

export const SchemaInspectArgsSchema = z.object({
  schema: z.string().optional(),
  table: z.string().optional(),
});

export const ListTablesArgsSchema = z.object({
  schema: z.string().optional(),
});

export const DescribeTableArgsSchema = z.object({
  schema: z.string().optional(),
  table: z.string(),
});

export const ExplainArgsSchema = z.object({
  sql: z.string(),
  params: z.array(z.any()).optional().default([]),
  analyze: z.boolean().optional().default(false),
});

export const TransactionArgsSchema = z.object({
  operations: z
    .array(
      z.object({
        sql: z.string(),
        params: z.array(z.any()).optional().default([]),
      })
    )
    .min(1),
});

export const ConfirmDDLArgsSchema = z.object({
  token: z.string(),
});
