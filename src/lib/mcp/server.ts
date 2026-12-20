import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpActor } from "@/lib/mcp/oauth";
import { registerLookupTools } from "@/lib/mcp/tools/lookups";
import { registerReportTools } from "@/lib/mcp/tools/reports";
import { registerExtraReadTools } from "@/lib/mcp/tools/reads-extra";
import { registerWriteTools } from "@/lib/mcp/tools/writes";
import { registerOrderAndCatalogWriteTools } from "@/lib/mcp/tools/writes-orders";
import { registerOpsAndCatalogTools } from "@/lib/mcp/tools/writes-ops";

export function createMcpServer(actor: McpActor, origin: string): McpServer {
  const server = new McpServer(
    {
      name: "demo-inventory-mcp",
      version: "1.4.0",
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        "MCP server for this shop's Inventory, Billing & Accounts software. All monetary values include exact integer paisa (1 PKR = 100 paisa), rupees, and formatted PKR. Quantities use thousandths of the unit (qtyMilli) plus formatted strings. All data and actions are strictly scoped to the authenticated user's live shop permissions and granted OAuth scope. For ALL write tools (expenses, payments, cheques, quotations, bills, purchases, POs, returns, transfers, stock adjustments, voids, reversals, customers, suppliers, products), ALWAYS call with mode='preview' first when supported, display the returned visualCard (formatted invoice/voucher preview) and clickable verificationUrl to the user for confirmation, and only then call with mode='commit' and a unique idempotencyKey. Owners can monitor and undo AI changes within 24 hours at /ai-activity. IMPORTANT: NEVER generate, draw, or fabricate an image of an invoice, quotation, purchase order, receipt, voucher, or report using image generation tools — the shop uses its own exact print template and uploaded letterhead. Whenever the user asks to see an invoice or document visually / as an image, give them the real software link (e.g., printUrl / verificationUrl / challanUrl) so they see the exact document with letterhead.",
      maxToolInputElements: 200,
    }
  );

  registerLookupTools(server, actor, origin);
  registerReportTools(server, actor, origin);
  registerExtraReadTools(server, actor, origin);
  registerWriteTools(server, actor, origin);
  registerOrderAndCatalogWriteTools(server, actor, origin);
  registerOpsAndCatalogTools(server, actor, origin);

  return server;
}
