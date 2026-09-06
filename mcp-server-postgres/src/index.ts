import "dotenv/config";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createLogger, pinoAuditSink } from "./audit.js";
import { loadConfig, ServerConfig } from "./config.js";
import { SqlGateway } from "./gateway.js";
import { resolveNlProvider } from "./nl.js";
import { createPools } from "./pool.js";
import { createToolDispatcher, toolDefinitions } from "./tools.js";
import { SQLValidator } from "./validation.js";

export function createServer(config: ServerConfig, gateway: SqlGateway) {
  const server = new Server(
    { name: "mcp-server-postgres", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  const callTool = createToolDispatcher({
    gateway,
    config,
    nlProvider: resolveNlProvider(),
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolDefinitions(config),
  }));

  server.setRequestHandler(
    CallToolRequestSchema,
    async (request): Promise<CallToolResult> =>
      callTool(request.params.name, request.params.arguments)
  );

  return server;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger();
  const validator = new SQLValidator(config.permissionTier);
  const { primary, replica } = createPools(config);
  const gateway = new SqlGateway({
    config,
    validator,
    primary,
    replica,
    audit: pinoAuditSink(logger),
  });

  const server = createServer(config, gateway);
  await server.connect(new StdioServerTransport());

  const shutdown = async () => {
    await gateway.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  process.stderr.write(
    `mcp-server-postgres ready [tier=${config.permissionTier} schema=${config.defaultSchema} max_rows=${config.maxRows}]\n`
  );
}

// Only start the transport when this file is the process entrypoint, so the
// wiring above can be imported by a test without opening a database pool.
if (require.main === module) {
  main().catch((error: unknown) => {
    // The previous version exited silently, which made a misconfiguration look
    // like a crash with no cause at all.
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`mcp-server-postgres failed to start: ${message}\n`);
    process.exit(1);
  });
}
