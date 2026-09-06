import { ServerConfig } from "./config.js";
import { SqlGateway } from "./gateway.js";
import { NlProviderNotConfiguredError, NlToSqlProvider } from "./nl.js";
import {
  ConfirmDDLArgsSchema,
  DescribeTableArgsSchema,
  ExplainArgsSchema,
  ListTablesArgsSchema,
  NLQueryArgsSchema,
  QueryArgsSchema,
  SchemaInspectArgsSchema,
  TransactionArgsSchema,
} from "./types.js";

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
  /** The MCP result schema is a passthrough object; this keeps it assignable. */
  [key: string]: unknown;
}

export interface ToolDeps {
  gateway: SqlGateway;
  config: ServerConfig;
  nlProvider?: NlToSqlProvider | null;
}

const json = (value: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
});

export function toolDefinitions(config: ServerConfig): ToolDefinition[] {
  return [
    {
      name: "query",
      description:
        `Execute one validated SQL statement. Reads are always bounded (max ${config.maxRows} rows ` +
        `per page). Statement stacking, SELECT *, unqualified table names and unbounded ` +
        `UPDATE/DELETE are rejected. Current tier: ${config.permissionTier}.`,
      inputSchema: {
        type: "object",
        properties: {
          sql: { type: "string", description: "A single SQL statement." },
          params: { type: "array", description: "Values bound to $1, $2, ..." },
          page: { type: "number", default: 1 },
          page_size: { type: "number", default: Math.min(100, config.maxRows) },
          include_total_count: {
            type: "boolean",
            default: false,
            description: "Run a second scan to compute an exact total. Off by default.",
          },
        },
        required: ["sql"],
      },
    },
    {
      name: "nl_query",
      description:
        "Translate a natural-language request into SQL. NOT CONFIGURED in this build: no " +
        "NL->SQL provider is registered, so this tool always returns an error. Use " +
        "schema_inspect and query instead.",
      inputSchema: {
        type: "object",
        properties: { request: { type: "string" }, context: { type: "object" } },
        required: ["request"],
      },
    },
    {
      name: "schema_inspect",
      description: "List the tables in a schema, or describe one table in full.",
      inputSchema: {
        type: "object",
        properties: { schema: { type: "string" }, table: { type: "string" } },
      },
    },
    {
      name: "list_tables",
      description: "List the base tables in a schema.",
      inputSchema: { type: "object", properties: { schema: { type: "string" } } },
    },
    {
      name: "describe_table",
      description:
        "Column definitions, indexes with their ordered column lists, and foreign keys with " +
        "their referenced columns.",
      inputSchema: {
        type: "object",
        properties: { schema: { type: "string" }, table: { type: "string" } },
        required: ["table"],
      },
    },
    {
      name: "explain",
      description:
        "EXPLAIN (FORMAT JSON) for a statement. analyze:true uses EXPLAIN ANALYZE, which " +
        "executes the statement, and is therefore accepted only for reads.",
      inputSchema: {
        type: "object",
        properties: {
          sql: { type: "string" },
          params: { type: "array" },
          analyze: { type: "boolean", default: false },
        },
        required: ["sql"],
      },
    },
    {
      name: "transaction",
      description:
        "Execute several statements atomically in one BEGIN/COMMIT block. Every statement is " +
        "validated against the current tier before BEGIN is issued.",
      inputSchema: {
        type: "object",
        properties: {
          operations: {
            type: "array",
            items: {
              type: "object",
              properties: { sql: { type: "string" }, params: { type: "array" } },
              required: ["sql"],
            },
          },
        },
        required: ["operations"],
      },
    },
    {
      name: "confirm_ddl",
      description:
        "Execute a DDL statement previously prepared by `query`, using its single-use token.",
      inputSchema: {
        type: "object",
        properties: { token: { type: "string" } },
        required: ["token"],
      },
    },
  ];
}

/**
 * Tool dispatch, with no transport attached. Keeping this separate from the
 * MCP wiring is what lets the bypass tests call the tools exactly the way a
 * client would, offline.
 */
export function createToolDispatcher(deps: ToolDeps) {
  const { gateway, config } = deps;
  const nlProvider = deps.nlProvider ?? null;

  return async function callTool(name: string, args: unknown): Promise<ToolResult> {
    try {
      switch (name) {
        case "query": {
          const a = QueryArgsSchema.parse(args);
          // The gateway classifies the statement and routes it: DDL is parked
          // behind the confirmation flow, everything else executes.
          const outcome = await gateway.submit(a.sql, a.params, {
            page: a.page,
            pageSize: a.page_size,
            includeTotalCount: a.include_total_count,
          });
          if (outcome.kind === "confirmation_required") {
            return json({
              status: "confirmation_required",
              message: "High-risk DDL detected. Call confirm_ddl with this token to execute it.",
              token: outcome.pending.token,
              expires_at: new Date(outcome.pending.expiresAt).toISOString(),
              sql: outcome.pending.sql,
            });
          }
          return json(outcome.result);
        }

        case "nl_query": {
          const a = NLQueryArgsSchema.parse(args);
          if (!nlProvider) throw new NlProviderNotConfiguredError();
          const translated = await nlProvider.translate(a.request, a.context);
          // Provider output is client-grade input: it goes through the gateway
          // like any other statement, with no extra trust.
          const result = await gateway.runQuery(translated.sql, translated.params, {
            pageSize: config.maxRows,
          });
          return json({ provider: nlProvider.name, rationale: translated.rationale, ...result });
        }

        case "schema_inspect": {
          const a = SchemaInspectArgsSchema.parse(args);
          const schema = a.schema || config.defaultSchema;
          if (a.table) return json(await gateway.describeTable(schema, a.table));
          return json({ schema, tables: await gateway.listTables(schema) });
        }

        case "list_tables": {
          const a = ListTablesArgsSchema.parse(args);
          const schema = a.schema || config.defaultSchema;
          return json({ schema, tables: await gateway.listTables(schema) });
        }

        case "describe_table": {
          const a = DescribeTableArgsSchema.parse(args);
          return json(await gateway.describeTable(a.schema || config.defaultSchema, a.table));
        }

        case "explain": {
          const a = ExplainArgsSchema.parse(args);
          const plan = await gateway.runExplain(a.sql, a.params, a.analyze);
          return json({ sql: a.sql, analyze: a.analyze, plan });
        }

        case "transaction": {
          const a = TransactionArgsSchema.parse(args);
          const results = await gateway.runTransaction(a.operations);
          return json({ status: "committed", operations: a.operations.length, results });
        }

        case "confirm_ddl": {
          const a = ConfirmDDLArgsSchema.parse(args);
          const result = await gateway.confirmDDL(a.token);
          return json({ status: "executed", sql: result.sql });
        }

        default:
          throw new Error(`Unknown tool: ${name}`);
      }
    } catch (error: any) {
      return {
        content: [{ type: "text", text: `${error?.name ?? "Error"}: ${error?.message ?? error}` }],
        isError: true,
      };
    }
  };
}
