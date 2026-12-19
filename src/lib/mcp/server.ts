import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpActor } from "@/lib/mcp/oauth";
import { registerLookupTools } from "@/lib/mcp/tools/lookups";
import { registerReportTools } from "@/lib/mcp/tools/reports";

export function createMcpServer(actor: McpActor, origin: string): McpServer {
  const server = new McpServer(
    {
      name: "demo-inventory-mcp",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        "Read-only MCP server for this shop's Inventory, Billing & Accounts software. All monetary values include exact integer paisa (1 PKR = 100 paisa), rupees, and formatted PKR. Quantities use thousandths of the unit (qtyMilli) plus formatted strings. All data is strictly scoped to the authenticated user's live shop permissions.",
      maxToolInputElements: 200,
    }
  );

  registerLookupTools(server, actor, origin);
  registerReportTools(server, actor, origin);

  return server;
}
