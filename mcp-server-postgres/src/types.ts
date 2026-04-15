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
  total_count: z.number().int().nullable(),
  page: z.number().int(),
  page_size: z.number().int(),
  has_more: z.boolean(),
  explain_plan: z.any(),
  execution_ms: z.number(),
  warnings: z.array(z.string()),
});

export type QueryResponse = z.infer<typeof QueryResponseSchema>;

export interface SchemaInfo {
  schema: string;
  tables: TableDefinition[];
}

export interface TableDefinition {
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
  description?: string;
}

export interface IndexDefinition {
  name: string;
  columns: string[];
  unique: boolean;
}

export interface ForeignKeyDefinition {
  name: string;
  column: string;
  referencedTable: string;
  referencedColumn: string;
}

export interface AuditLogEntry {
  timestamp: string;
  session_id: string;
  operation_type: "QUERY" | "AGGREGATE" | "REPORT" | "MUTATION" | "SCHEMA_INSPECTION" | "ADMIN";
  affected_tables: string[];
  row_count: number | null;
  execution_ms: number;
  agent_identity: string;
  error?: string;
}

export const QueryArgsSchema = z.object({
  sql: z.string(),
  params: z.array(z.any()).optional().default([]),
  page: z.number().int().min(1).optional().default(1),
  page_size: z.number().int().min(1).max(1000).optional().default(100),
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
  operations: z.array(z.object({
    sql: z.string(),
    params: z.array(z.any()).optional().default([]),
  })),
});

export const ConfirmDDLArgsSchema = z.object({
  token: z.string(),
});
