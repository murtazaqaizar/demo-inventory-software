import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { can } from "@/lib/permissions";
import type { McpActor } from "@/lib/mcp/oauth";
import { assertPerm, dateSchema, errText, idSchema, McpToolError, READ_ONLY_ANNOTATIONS } from "@/lib/mcp/helpers";
import { renderCustomerLedgerPng, renderInvoicePng } from "@/lib/mcp/render-images";

export function registerImageTools(server: McpServer, actor: McpActor, origin: string): void {
  if (can(actor.access, "billing")) {
    server.registerTool(
      "get_invoice_image",
      {
        title: "Get exact invoice PNG image (with letterhead)",
        description:
          "Renders and returns the EXACT real PNG image of an invoice as it looks in the shop software (A4 ruled sheet with uploaded letterhead if configured). Use this whenever the user asks for an invoice image, picture, copy, or screenshot. DO NOT draw or generate your own invoice image.",
        inputSchema: z.strictObject({
          invoiceId: idSchema.optional(),
          number: z.number().int().positive().max(1_000_000_000).optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async (args) => {
        try {
          assertPerm(actor, "billing");
          if ((args.invoiceId ? 1 : 0) + (args.number ? 1 : 0) !== 1) {
            throw new McpToolError("Provide exactly one of invoiceId or number.");
          }
          const rendered = await renderInvoicePng({
            invoiceId: args.invoiceId,
            number: args.number,
          });
          if (!rendered) throw new McpToolError("Invoice not found.");

          return {
            content: [
              {
                type: "image" as const,
                data: rendered.buffer.toString("base64"),
                mimeType: "image/png",
              },
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    invoiceId: rendered.invoiceId,
                    number: rendered.number,
                    customerName: rendered.customerName,
                    total: rendered.totalFormatted,
                    printUrl: `${origin}/billing/${rendered.invoiceId}/print`,
                    note: "EXACT invoice image rendered by the shop software (including uploaded letterhead when configured). Display this image directly to the user — do NOT redraw or regenerate it.",
                  },
                  null,
                  2
                ),
              },
            ],
          };
        } catch (err) {
          if (err instanceof McpToolError) return errText(err.message);
          return errText("Could not render invoice image. Open the print URL in the software.");
        }
      }
    );
  }

  if (can(actor.access, "customers")) {
    server.registerTool(
      "get_customer_ledger_image",
      {
        title: "Get exact customer credit ledger PNG image",
        description:
          "Renders and returns the EXACT real PNG image of a customer's credit ledger (Bills table, Running statement, Opening/Billed/Received/Outstanding) as it looks in the shop software. Use this whenever the user asks for a customer ledger/statement image or picture. DO NOT draw or generate your own image.",
        inputSchema: z.strictObject({
          customerId: idSchema,
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          showVoided: z.boolean().default(false),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async (args) => {
        try {
          assertPerm(actor, "customers");
          const rendered = await renderCustomerLedgerPng({
            customerId: args.customerId,
            from: args.from,
            to: args.to,
            showVoided: args.showVoided,
          });
          if (!rendered) throw new McpToolError("Customer not found.");

          return {
            content: [
              {
                type: "image" as const,
                data: rendered.buffer.toString("base64"),
                mimeType: "image/png",
              },
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    customerId: rendered.customerId,
                    customerName: rendered.customerName,
                    outstanding: rendered.outstandingFormatted,
                    ...(rendered.cut ? { notAllShown: rendered.cut } : {}),
                    ledgerUrl: `${origin}/customers/${rendered.customerId}`,
                    note: "EXACT customer ledger image rendered by the shop software. Display this image directly to the user — do NOT redraw or regenerate it.",
                  },
                  null,
                  2
                ),
              },
            ],
          };
        } catch (err) {
          if (err instanceof McpToolError) return errText(err.message);
          return errText("Could not render customer ledger image. Open the ledger URL in the software.");
        }
      }
    );
  }
}
