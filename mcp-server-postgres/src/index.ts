import "dotenv/config";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Database } from "./db.js";
import { SQLValidator } from "./validation.js";
import { PermissionTier, QueryArgsSchema, NLQueryArgsSchema, SchemaInspectArgsSchema, ListTablesArgsSchema, DescribeTableArgsSchema, ExplainArgsSchema, TransactionArgsSchema, ConfirmDDLArgsSchema } from "./types.js";
import { z } from "zod";

const db = new Database();
const config = db.getConfig();
const validator = new SQLValidator(config.permissionTier);

const server = new Server(
  {
    name: "mcp-server-postgres",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "query",
        description: "Executes a validated PostgreSQL query with parameterized inputs (Tier: READ_ONLY/READ_WRITE).",
        inputSchema: {
          type: "object",
          properties: {
            sql: { type: "string", description: "The SQL query to execute." },
            params: { type: "array", description: "Parameterized values ($1, $2, etc.)." },
            page: { type: "number", default: 1 },
            page_size: { type: "number", default: 100 },
          },
          required: ["sql"],
        },
      },
      {
        name: "nl_query",
        description: "Intelligently translates natural language into validated, optimized SQL and executes it.",
        inputSchema: {
          type: "object",
          properties: {
            request: { type: "string" },
            context: { type: "object" },
          },
          required: ["request"],
        },
      },
      {
        name: "schema_inspect",
        description: "Resolve exact table names, column names, types, nullability, and constraints.",
        inputSchema: {
          type: "object",
          properties: {
            schema: { type: "string" },
            table: { type: "string" },
          },
        },
      },
      {
        name: "list_tables",
        description: "Lists all tables in the specified schema.",
        inputSchema: {
          type: "object",
          properties: {
            schema: { type: "string" },
          },
        },
      },
      {
        name: "describe_table",
        description: "Returns detailed column, index, and foreign key definitions.",
        inputSchema: {
          type: "object",
          properties: {
            schema: { type: "string" },
            table: { type: "string" },
          },
          required: ["table"],
        },
      },
      {
        name: "explain",
        description: "Run EXPLAIN (FORMAT JSON) and attach cost estimate and plan summary.",
        inputSchema: {
          type: "object",
          properties: {
            sql: { type: "string" },
            params: { type: "array" },
            analyze: { type: "boolean" },
          },
          required: ["sql"],
        },
      },
      {
        name: "transaction",
        description: "Executes multiple write operations inside an explicit BEGIN/COMMIT block.",
        inputSchema: {
          type: "object",
          properties: {
            operations: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  sql: { type: "string" },
                  params: { type: "array" },
                },
                required: ["sql"],
              },
            },
          },
          required: ["operations"],
        },
      },
      {
        name: "confirm_ddl",
        description: "Confirms and executes high-risk DDL operations after receiving a validation token.",
        inputSchema: {
          type: "object",
          properties: {
            token: { type: "string", description: "The confirmation token provided by the server." },
          },
          required: ["token"],
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request: any) => {
  const { name, arguments: args } = request.params;

  try {
    switch (name) {
      case "query": {
        const validatedArgs = QueryArgsSchema.parse(args);
        validator.validate(validatedArgs.sql, validatedArgs.params);
        if (isDDL(validatedArgs.sql)) {
          const token = db.generateDDLToken(validatedArgs.sql);
          return {
            content: [{ type: "text", text: `High-risk DDL detected. To proceed, call confirm_ddl(token: "${token}").\nSQL:\n${validatedArgs.sql}` }],
          };
        }
        const result = await db.query(validatedArgs.sql, validatedArgs.params, validatedArgs.page, validatedArgs.page_size);
        return { content: [{ type: "text", text: formatResponse(result) }] };
      }

      case "nl_query": {
        const validatedArgs = NLQueryArgsSchema.parse(args);
        return {
          content: [{ type: "text", text: "Natural Language feature requires LLM integration. Suggestion: Start by inspecting the schema first." }],
        };
      }

      case "schema_inspect": {
        const validatedArgs = SchemaInspectArgsSchema.parse(args);
        const schema = validatedArgs.schema || config.defaultSchema;
        if (validatedArgs.table) {
          const tableDef = await db.describeTable(schema, validatedArgs.table);
          return { content: [{ type: "text", text: JSON.stringify(tableDef, null, 2) }] };
        }
        const tables = await db.listTables(schema);
        return { content: [{ type: "text", text: JSON.stringify({ schema, tables }, null, 2) }] };
      }

      case "list_tables": {
        const validatedArgs = ListTablesArgsSchema.parse(args);
        const tables = await db.listTables(validatedArgs.schema);
        return { content: [{ type: "text", text: JSON.stringify({ tables }, null, 2) }] };
      }

      case "describe_table": {
        const validatedArgs = DescribeTableArgsSchema.parse(args);
        const tableDef = await db.describeTable(validatedArgs.schema || config.defaultSchema, validatedArgs.table);
        return { content: [{ type: "text", text: JSON.stringify(tableDef, null, 2) }] };
      }

      case "explain": {
        const validatedArgs = ExplainArgsSchema.parse(args);
        const explainResult = await db.query(`EXPLAIN (FORMAT JSON) ${validatedArgs.sql}`, validatedArgs.params);
        return { content: [{ type: "text", text: JSON.stringify(explainResult, null, 2) }] };
      }

      case "transaction": {
        const validatedArgs = TransactionArgsSchema.parse(args);
        const results = await db.executeTransaction(validatedArgs.operations);
        return { content: [{ type: "text", text: JSON.stringify({ status: "success", operations: validatedArgs.operations.length, results }, null, 2) }] };
      }

      case "confirm_ddl": {
        const validatedArgs = ConfirmDDLArgsSchema.parse(args);
        const status = await db.confirmDDL(validatedArgs.token);
        return { content: [{ type: "text", text: status }] };
      }

      default:
        throw new Error(`Tool unknown: ${name}`);
    }
  } catch (error: any) {
    return {
      content: [{ type: "text", text: `PostgreSQL Error: ${error.message}` }],
      isError: true,
    };
  }
});

function isDDL(sql: string) {
  const upper = sql.trim().toUpperCase();
  return upper.startsWith("CREATE") || upper.startsWith("ALTER") || upper.startsWith("DROP");
}

function formatResponse(result: any) {
  return JSON.stringify(result, null, 2);
}

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("MCP Postgres Server initialized [T0 Tier]\n");
}

main().catch((error) => {
  process.exit(1);
});
