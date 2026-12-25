import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpActor } from "@/lib/mcp/oauth";
import { registerLookupTools } from "@/lib/mcp/tools/lookups";
import { registerReportTools } from "@/lib/mcp/tools/reports";
import { registerExtraReadTools } from "@/lib/mcp/tools/reads-extra";
import { registerImageTools } from "@/lib/mcp/tools/images";
import { registerWriteTools } from "@/lib/mcp/tools/writes";
import { registerOrderAndCatalogWriteTools } from "@/lib/mcp/tools/writes-orders";
import { registerOpsAndCatalogTools } from "@/lib/mcp/tools/writes-ops";

export function createMcpServer(actor: McpActor, origin: string): McpServer {
  const server = new McpServer(
    {
      name: "demo-inventory-mcp",
      version: "1.5.0",
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        "MCP server for this shop's Inventory, Billing & Accounts software. All monetary values include exact integer paisa (1 PKR = 100 paisa), rupees, and formatted PKR. Quantities use thousandths of the unit (qtyMilli) plus formatted strings. All data and actions are strictly scoped to the authenticated user's live shop permissions and granted OAuth scope. For ALL write tools (expenses, payments, cheques, quotations, bills, purchases, POs, returns, transfers, stock adjustments, voids, reversals, customers, suppliers, products), ALWAYS call with mode='preview' first when supported, display the returned visualCard (formatted invoice/voucher preview) and clickable verificationUrl to the user for confirmation, and only then call with mode='commit' and a unique idempotencyKey. Owners can monitor and undo AI changes within 24 hours at /ai-activity. IMPORTANT: Whenever the user asks for an invoice or customer credit ledger image/picture/screenshot/copy, ALWAYS call `get_invoice_image` or `get_customer_ledger_image` to return the EXACT real PNG image from the shop software (with letterhead if uploaded). NEVER draw, script, generate, or fabricate your own invoice/ledger image.",
      maxToolInputElements: 200,
    }
  );

  registerLookupTools(server, actor, origin);
  registerReportTools(server, actor, origin);
  registerExtraReadTools(server, actor, origin);
  registerImageTools(server, actor, origin);
  registerWriteTools(server, actor, origin);
  registerOrderAndCatalogWriteTools(server, actor, origin);
  registerOpsAndCatalogTools(server, actor, origin);

  return server;
}
