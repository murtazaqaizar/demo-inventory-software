import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpActor } from "@/lib/mcp/oauth";
import { registerLookupTools } from "@/lib/mcp/tools/lookups";
import { registerReportTools } from "@/lib/mcp/tools/reports";
import { registerWriteTools } from "@/lib/mcp/tools/writes";

export function createMcpServer(actor: McpActor, origin: string): McpServer {
  const server = new McpServer(
    {
      name: "demo-inventory-mcp",
      version: "1.1.0",
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        "MCP server for this shop's Inventory, Billing & Accounts software. All monetary values include exact integer paisa (1 PKR = 100 paisa), rupees, and formatted PKR. Quantities use thousandths of the unit (qtyMilli) plus formatted strings. All data and actions are strictly scoped to the authenticated user's live shop permissions and granted OAuth scope. For write tools (record_expense, record_customer_payment, record_supplier_payment, record_cheque), ALWAYS call with mode='preview' first, show the resolved summary and any warnings to the user for confirmation, and only then call with mode='commit' and a unique idempotencyKey.",
      maxToolInputElements: 200,
    }
  );

  registerLookupTools(server, actor, origin);
  registerReportTools(server, actor, origin);
  registerWriteTools(server, actor, origin);

  return server;
}
