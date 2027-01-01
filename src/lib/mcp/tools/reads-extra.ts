import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { prisma } from "@/lib/prisma";
import { can } from "@/lib/permissions";
import { dateInputValue, dayEnd, dayStart } from "@/lib/dates";
import { formatQtyUnit, lineAmount } from "@/lib/qty";
import { docTotal } from "@/lib/receivables";
import { poLabel } from "@/lib/purchase-orders";
import { productLabel } from "@/lib/product-label";
import { inferEntityFromResponse, isUndoableEntityType, isWithinUndoWindow, toolLabel } from "@/lib/mcp/undo";
import type { McpActor } from "@/lib/mcp/oauth";
import {
  assertDateOrder,
  assertPerm,
  canSeeCosts,
  dateSchema,
  idSchema,
  limitSchema,
  McpToolError,
  money,
  querySchema,
  READ_ONLY_ANNOTATIONS,
  runTool,
} from "@/lib/mcp/helpers";

export function registerExtraReadTools(server: McpServer, actor: McpActor, origin: string): void {
  const showCosts = canSeeCosts(actor);

  // 1. list_purchases (cash, bank, and credit purchases)
  if (can(actor.access, "purchases")) {
    server.registerTool(
      "list_purchases",
      {
        title: "List all purchases (cash, bank, and credit)",
        description:
          "Lists purchases across cash, bank, and credit with optional date, supplier, and status filters. Cost figures are shown only when caller has costs permission.",
        inputSchema: z.strictObject({
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          supplierId: idSchema.optional(),
          status: z.enum(["ACTIVE", "VOIDED", "ALL"]).default("ACTIVE"),
          limit: limitSchema.default(25),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "purchases");
          assertDateOrder(args.from, args.to);
          const rows = await prisma.purchase.findMany({
            where: {
              ...(args.status !== "ALL" ? { status: args.status } : {}),
              ...(args.supplierId ? { supplierId: args.supplierId } : {}),
              ...(args.from || args.to
                ? {
                    date: {
                      ...(args.from ? { gte: dayStart(args.from) } : {}),
                      ...(args.to ? { lte: dayEnd(args.to) } : {}),
                    },
                  }
                : {}),
            },
            include: {
              supplier: { select: { id: true, name: true } },
              paidFromAccount: { select: { id: true, name: true } },
              items: { select: { qtyMilli: true, supplierUnitCostPaisa: true, landedUnitCostPaisa: true } },
            },
            orderBy: [{ date: "desc" }, { number: "desc" }],
            take: args.limit,
          });
          return {
            returned: rows.length,
            purchases: rows.map((p) => {
              const goods = p.items.reduce((s, it) => s + lineAmount(it.qtyMilli, it.supplierUnitCostPaisa), 0);
              const extras = p.freightPaisa + p.dutyPaisa + p.clearingPaisa + p.transportPaisa;
              return {
                id: p.id,
                number: p.number,
                date: dateInputValue(p.date),
                status: p.status,
                onCredit: p.onCredit,
                isImport: p.isImport,
                noStock: p.noStock,
                supplier: p.supplier,
                paidFromAccount: p.paidFromAccount,
                itemCount: p.items.length,
                ...(showCosts
                  ? {
                      goodsValue: money(goods),
                      landedExtras: money(extras),
                      totalCost: money(goods + extras),
                    }
                  : {}),
                notes: p.notes,
                url: `${origin}/purchases/${p.id}`,
              };
            }),
          };
        })
    );

    // 2. get_purchase_detail
    server.registerTool(
      "get_purchase_detail",
      {
        title: "Get full purchase detail",
        description: "Returns full line items, supplier, landed extras, and linked PO for a purchase by ID or number.",
        inputSchema: z.strictObject({
          purchaseId: idSchema.optional(),
          number: z.number().int().positive().max(1_000_000_000).optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "purchases");
          if ((args.purchaseId ? 1 : 0) + (args.number ? 1 : 0) !== 1) {
            throw new McpToolError("Provide exactly one of purchaseId or number.");
          }
          const p = await prisma.purchase.findFirst({
            where: args.purchaseId ? { id: args.purchaseId } : { number: args.number! },
            include: {
              supplier: { select: { id: true, name: true, phone: true } },
              paidFromAccount: { select: { id: true, name: true, kind: true } },
              purchaseOrder: { select: { id: true, number: true, status: true } },
              items: {
                include: {
                  product: {
                    include: {
                      brand: { select: { name: true } },
                      category: { include: { unit: { select: { short: true } } } },
                    },
                  },
                  color: { select: { name: true } },
                  location: { select: { id: true, name: true } },
                },
              },
            },
          });
          if (!p) throw new McpToolError("Purchase not found.");
          const goods = p.items.reduce((s, it) => s + lineAmount(it.qtyMilli, it.supplierUnitCostPaisa), 0);
          const extras = p.freightPaisa + p.dutyPaisa + p.clearingPaisa + p.transportPaisa;
          return {
            id: p.id,
            number: p.number,
            date: dateInputValue(p.date),
            status: p.status,
            voidReason: p.voidReason,
            onCredit: p.onCredit,
            isImport: p.isImport,
            noStock: p.noStock,
            supplier: p.supplier,
            paidFromAccount: p.paidFromAccount,
            purchaseOrder: p.purchaseOrder ? { ...p.purchaseOrder, label: poLabel(p.purchaseOrder.number) } : null,
            notes: p.notes,
            ...(showCosts
              ? {
                  goodsValue: money(goods),
                  freight: money(p.freightPaisa),
                  duty: money(p.dutyPaisa),
                  clearing: money(p.clearingPaisa),
                  transport: money(p.transportPaisa),
                  landedExtras: money(extras),
                  totalCost: money(goods + extras),
                }
              : {}),
            items: p.items.map((it) => {
              const unit = it.product.category?.unit?.short ?? "pcs";
              return {
                productId: it.productId,
                label: productLabel(it.product),
                color: it.color?.name ?? null,
                location: it.location.name,
                qtyMilli: it.qtyMilli,
                qtyFormatted: formatQtyUnit(it.qtyMilli, unit),
                ...(showCosts
                  ? {
                      supplierUnitCost: money(it.supplierUnitCostPaisa),
                      landedUnitCost: money(it.landedUnitCostPaisa),
                    }
                  : {}),
              };
            }),
            url: `${origin}/purchases/${p.id}`,
          };
        })
    );
  }

  // 3. list_returns
  if (can(actor.access, "returns")) {
    server.registerTool(
      "list_returns",
      {
        title: "List customer returns / credit notes",
        description: "Lists customer returns with line items, refund method, and linked invoice.",
        inputSchema: z.strictObject({
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          customerId: idSchema.optional(),
          limit: limitSchema.default(25),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "returns");
          assertDateOrder(args.from, args.to);
          const rows = await prisma.creditNote.findMany({
            where: {
              ...(args.customerId ? { customerId: args.customerId } : {}),
              ...(args.from || args.to
                ? {
                    date: {
                      ...(args.from ? { gte: dayStart(args.from) } : {}),
                      ...(args.to ? { lte: dayEnd(args.to) } : {}),
                    },
                  }
                : {}),
            },
            include: {
              customer: { select: { id: true, name: true } },
              invoice: { select: { id: true, number: true } },
              items: { include: { product: { include: { brand: { select: { name: true } } } }, color: { select: { name: true } } } },
            },
            orderBy: [{ date: "desc" }, { number: "desc" }],
            take: args.limit,
          });
          return {
            returned: rows.length,
            returns: rows.map((r) => {
              const total = r.items.reduce((s, it) => s + lineAmount(it.qtyMilli, it.ratePaisa), 0);
              return {
                id: r.id,
                number: r.number,
                date: dateInputValue(r.date),
                customer: r.customer,
                invoice: r.invoice,
                refundMethod: r.refundMethod,
                reason: r.reason,
                total: money(total),
                items: r.items.map((it) => ({
                  name: it.product ? productLabel(it.product, it.color?.name) : it.description ?? "Custom item",
                  qtyFormatted: formatQtyUnit(it.qtyMilli, it.unit),
                  rate: money(it.ratePaisa),
                  lineTotal: money(lineAmount(it.qtyMilli, it.ratePaisa)),
                })),
              };
            }),
          };
        })
    );
  }

  // 4 & 5. list_transfers & get_transfer_detail
  if (can(actor.access, "transfers")) {
    server.registerTool(
      "list_transfers",
      {
        title: "List stock transfers",
        description: "Lists stock transfers between locations.",
        inputSchema: z.strictObject({
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          limit: limitSchema.default(25),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "transfers");
          assertDateOrder(args.from, args.to);
          const rows = await prisma.stockTransfer.findMany({
            where:
              args.from || args.to
                ? {
                    createdAt: {
                      ...(args.from ? { gte: dayStart(args.from) } : {}),
                      ...(args.to ? { lte: dayEnd(args.to) } : {}),
                    },
                  }
                : undefined,
            include: {
              fromLocation: { select: { id: true, name: true } },
              toLocation: { select: { id: true, name: true } },
              _count: { select: { movements: true } },
            },
            orderBy: { createdAt: "desc" },
            take: args.limit,
          });
          return {
            returned: rows.length,
            transfers: rows.map((t) => ({
              id: t.id,
              number: t.number,
              date: dateInputValue(t.createdAt),
              fromLocation: t.fromLocation,
              toLocation: t.toLocation,
              lineCount: Math.round(t._count.movements / 2),
              note: t.note,
              username: t.username,
              url: `${origin}/transfers/${t.id}`,
            })),
          };
        })
    );

    server.registerTool(
      "get_transfer_detail",
      {
        title: "Get stock transfer detail",
        description: "Returns full line items for a stock transfer by ID or number.",
        inputSchema: z.strictObject({
          transferId: idSchema.optional(),
          number: z.number().int().positive().max(1_000_000_000).optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "transfers");
          if ((args.transferId ? 1 : 0) + (args.number ? 1 : 0) !== 1) {
            throw new McpToolError("Provide exactly one of transferId or number.");
          }
          const t = await prisma.stockTransfer.findFirst({
            where: args.transferId ? { id: args.transferId } : { number: args.number! },
            include: {
              fromLocation: { select: { id: true, name: true } },
              toLocation: { select: { id: true, name: true } },
              movements: {
                where: { qtyMilli: { gt: 0 } },
                include: {
                  product: {
                    include: {
                      brand: { select: { name: true } },
                      category: { include: { unit: { select: { short: true } } } },
                    },
                  },
                  color: { select: { name: true } },
                },
              },
            },
          });
          if (!t) throw new McpToolError("Stock transfer not found.");
          return {
            id: t.id,
            number: t.number,
            date: dateInputValue(t.createdAt),
            fromLocation: t.fromLocation,
            toLocation: t.toLocation,
            note: t.note,
            username: t.username,
            items: t.movements.map((m) => ({
              productId: m.productId,
              label: productLabel(m.product),
              color: m.color?.name ?? null,
              qtyFormatted: formatQtyUnit(m.qtyMilli, m.product.category?.unit?.short ?? "pcs"),
            })),
            url: `${origin}/transfers/${t.id}`,
          };
        })
    );
  }

  // 6. get_quotation_detail
  if (can(actor.access, "quotations")) {
    server.registerTool(
      "get_quotation_detail",
      {
        title: "Get full quotation detail",
        description: "Returns full line items, discount, and totals for a quotation by ID or number.",
        inputSchema: z.strictObject({
          quotationId: idSchema.optional(),
          number: z.number().int().positive().max(1_000_000_000).optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "quotations");
          if ((args.quotationId ? 1 : 0) + (args.number ? 1 : 0) !== 1) {
            throw new McpToolError("Provide exactly one of quotationId or number.");
          }
          const q = await prisma.quotation.findFirst({
            where: args.quotationId ? { id: args.quotationId } : { number: args.number! },
            include: {
              customer: { select: { id: true, name: true, phone: true } },
              items: { include: { product: { include: { brand: { select: { name: true } } } }, color: { select: { name: true } } } },
              payments: true,
            },
          });
          if (!q) throw new McpToolError("Quotation not found.");
          return {
            id: q.id,
            number: `Q-${q.number}`,
            date: dateInputValue(q.date),
            status: q.status,
            customer: q.customer,
            notes: q.notes,
            discount: money(q.discountPaisa),
            total: money(docTotal(q)),
            items: q.items.map((it) => ({
              name: it.product ? productLabel(it.product, it.color?.name) : it.description ?? "Custom item",
              qtyFormatted: formatQtyUnit(it.qtyMilli, it.unit),
              rate: money(it.ratePaisa),
              lineTotal: money(it.isSample ? 0 : lineAmount(it.qtyMilli, it.ratePaisa)),
              isSample: it.isSample,
            })),
            payments: q.payments.map((p) => ({ method: p.method, amount: money(p.amountPaisa) })),
            printUrl: `${origin}/quotations/${q.id}/print`,
          };
        })
    );
  }

  // 7. get_purchase_order_detail
  if (can(actor.access, "purchaseOrders")) {
    server.registerTool(
      "get_purchase_order_detail",
      {
        title: "Get full purchase order detail",
        description: "Returns full lines and vendor details for a purchase order by ID or number.",
        inputSchema: z.strictObject({
          purchaseOrderId: idSchema.optional(),
          number: z.number().int().positive().max(1_000_000_000).optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "purchaseOrders");
          if ((args.purchaseOrderId ? 1 : 0) + (args.number ? 1 : 0) !== 1) {
            throw new McpToolError("Provide exactly one of purchaseOrderId or number.");
          }
          const po = await prisma.purchaseOrder.findFirst({
            where: args.purchaseOrderId ? { id: args.purchaseOrderId } : { number: args.number! },
            include: {
              supplier: { select: { id: true, name: true } },
              items: { include: { color: { select: { name: true } } }, orderBy: { position: "asc" } },
            },
          });
          if (!po) throw new McpToolError("Purchase order not found.");
          const total = po.items.reduce((s, it) => s + lineAmount(it.qtyMilli, it.ratePaisa), 0);
          return {
            id: po.id,
            number: poLabel(po.number),
            date: dateInputValue(po.date),
            status: po.status,
            vendorName: po.vendorName,
            vendorPhone: po.vendorPhone,
            vendorContact: po.vendorContact,
            vendorAddress: po.vendorAddress,
            supplier: po.supplier,
            notes: po.notes,
            total: money(total),
            lines: po.items.map((it) => ({
              description: it.description,
              productId: it.productId,
              color: it.color?.name ?? null,
              qtyFormatted: formatQtyUnit(it.qtyMilli, it.unit),
              rate: money(it.ratePaisa),
              lineTotal: money(lineAmount(it.qtyMilli, it.ratePaisa)),
            })),
            printUrl: `${origin}/purchase-orders/${po.id}/print`,
          };
        })
    );
  }

  // 8 & 9. list_ai_activity & list_audit_log (OWNER-only)
  if (actor.role === "OWNER") {
    server.registerTool(
      "list_ai_activity",
      {
        title: "List AI / MCP activity (Owner only)",
        description: "Shows what AI assistants created or changed on a given day, including undo status.",
        inputSchema: z.strictObject({
          day: dateSchema.optional(),
          limit: limitSchema.default(50),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          if (actor.role !== "OWNER") throw new McpToolError("Owner only.");
          const targetDay = args.day ?? dateInputValue(new Date());
          const rows = await prisma.mcpIdempotency.findMany({
            where: { createdAt: { gte: dayStart(targetDay), lte: dayEnd(targetDay) } },
            include: { user: { select: { username: true, name: true } } },
            orderBy: { createdAt: "desc" },
            take: args.limit,
          });
          return {
            day: targetDay,
            count: rows.length,
            monitorUrl: `${origin}/ai-activity?day=${targetDay}`,
            actions: rows.map((r) => ({
              id: r.id,
              time: r.createdAt.toISOString(),
              user: r.user.username,
              toolName: r.toolName,
              label: toolLabel(r.toolName),
              entityType: r.entityType,
              entityId: r.entityId,
              status: r.undoneAt ? "UNDONE" : r.status,
              undoneBy: r.undoneBy,
              undoNote: r.undoNote,
              undoable:
                r.status === "COMPLETED" &&
                !r.undoneAt &&
                isUndoableEntityType(r.entityType ?? inferEntityFromResponse(r.toolName, r.responseJson).entityType) &&
                isWithinUndoWindow(r.createdAt),
            })),
          };
        })
    );

    server.registerTool(
      "list_audit_log",
      {
        title: "Search shop audit / activity log (Owner only)",
        description: "Shows who did what across the app (staff and AI actions).",
        inputSchema: z.strictObject({
          query: querySchema.optional(),
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          limit: limitSchema.default(40),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          if (actor.role !== "OWNER") throw new McpToolError("Owner only.");
          assertDateOrder(args.from, args.to);
          const rows = await prisma.auditLog.findMany({
            where: {
              ...(args.query
                ? {
                    OR: [
                      { summary: { contains: args.query, mode: "insensitive" } },
                      { username: { contains: args.query, mode: "insensitive" } },
                      { action: { contains: args.query, mode: "insensitive" } },
                    ],
                  }
                : {}),
              ...(args.from || args.to
                ? {
                    createdAt: {
                      ...(args.from ? { gte: dayStart(args.from) } : {}),
                      ...(args.to ? { lte: dayEnd(args.to) } : {}),
                    },
                  }
                : {}),
            },
            orderBy: { createdAt: "desc" },
            take: args.limit,
          });
          return {
            returned: rows.length,
            logs: rows.map((l) => ({
              id: l.id,
              when: l.createdAt.toISOString(),
              username: l.username,
              action: l.action,
              entity: l.entity,
              summary: l.summary,
            })),
            activityUrl: `${origin}/activity`,
          };
        })
    );
  }
}
