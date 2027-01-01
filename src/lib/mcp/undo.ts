import { prisma } from "@/lib/prisma";
import { TX_OPTIONS } from "@/lib/tx";
import { audit } from "@/lib/audit";
import { formatPKR } from "@/lib/money";
import { formatQtyUnit, lineAmount } from "@/lib/qty";
import { closedPeriodError } from "@/lib/period";
import { getStockAtLocation } from "@/lib/stock";
import { lockProducts } from "@/lib/stock-lock";
import { locStockKey } from "@/lib/locations";
import { stockKey } from "@/lib/variants";
import { voidInvoice } from "@/app/(app)/billing/actions";
import { voidPurchase } from "@/app/(app)/purchases/actions";
import { voidExpense } from "@/app/(app)/expenses/actions";
import { reverseCustomerPayment } from "@/app/(app)/customers/actions";
import { deleteSupplier } from "@/app/(app)/suppliers/actions";
import { deleteProduct } from "@/app/(app)/products/actions";

export const MCP_UNDO_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours

export function isWithinUndoWindow(createdAt: Date, nowMs = Date.now()): boolean {
  return nowMs - createdAt.getTime() <= MCP_UNDO_WINDOW_MS;
}

export const UNDOABLE_ENTITY_TYPES = new Set([
  "Invoice",
  "Purchase",
  "Expense",
  "Payment",
  "Customer",
  "Supplier",
  "Product",
  "SupplierLedgerEntry",
  "Cheque",
  "Quotation",
  "PurchaseOrder",
  "CreditNote",
  "StockTransfer",
]);

export function isUndoableEntityType(entityType: string | null): boolean {
  return Boolean(entityType && UNDOABLE_ENTITY_TYPES.has(entityType));
}

export function resolveEntityLink(entityType: string | null, entityId: string | null): string | null {
  if (!entityType || !entityId) return null;
  switch (entityType) {
    case "Invoice":
    case "InvoiceVoid":
      return `/billing/${entityId}/print`;
    case "Purchase":
    case "PurchaseVoid":
      return `/purchases/${entityId}`;
    case "Expense":
    case "ExpenseVoid":
      return `/expenses`;
    case "PaymentReverse":
    case "CustomerEdit":
    case "Customer":
      return entityType !== "PaymentReverse" ? `/customers/${entityId}` : `/customers`;
    case "Cheque":
    case "ChequeStatus":
      return `/cheques`;
    case "StockAdjustment":
    case "Product":
      return `/products/${entityId}/ledger`;
    case "MoneyTransfer":
    case "MoneyAccount":
      return `/cash-bank`;
    case "Quotation":
      return `/quotations/${entityId}/print`;
    case "PurchaseOrder":
      return `/purchase-orders/${entityId}/print`;
    case "StockTransfer":
      return `/transfers/${entityId}`;
    case "Supplier":
      return `/suppliers/${entityId}`;
    case "CreditNote":
      return `/returns`;
    default:
      return null;
  }
}

export function toolLabel(toolName: string): string {
  switch (toolName) {
    case "create_invoice":
      return "Invoice / Bill";
    case "void_invoice":
      return "Void Invoice";
    case "void_purchase":
      return "Void Purchase";
    case "void_expense":
      return "Void Expense";
    case "reverse_customer_payment":
      return "Reverse Payment";
    case "set_cheque_status":
      return "Cheque Status";
    case "adjust_stock":
      return "Stock Adjustment";
    case "cash_bank_transfer":
      return "Cash/Bank Transfer";
    case "add_money_account":
      return "New Money Account";
    case "create_quotation":
      return "Quotation";
    case "create_purchase":
      return "Purchase";
    case "create_purchase_order":
      return "Purchase Order";
    case "create_return":
      return "Customer Return";
    case "create_stock_transfer":
      return "Stock Transfer";
    case "record_expense":
      return "Expense";
    case "record_customer_payment":
      return "Customer Payment";
    case "record_supplier_payment":
      return "Supplier Payment";
    case "record_cheque":
      return "Cheque";
    case "create_customer":
      return "New Customer";
    case "edit_customer":
      return "Customer Balance / Limit";
    case "create_supplier":
      return "New Supplier";
    case "create_product":
      return "New Product";
    default:
      return toolName.replace(/_/g, " ");
  }
}

/**
 * Fallback entity lookup for older Phase 2A/2B rows saved before entityType/entityId
 * columns were added, using the cached JSON response.
 */
export function inferEntityFromResponse(
  toolName: string,
  responseJson: string | null
): { entityType: string | null; entityId: string | null } {
  if (!responseJson) return { entityType: null, entityId: null };
  try {
    const r = JSON.parse(responseJson) as Record<string, unknown>;
    if (typeof r.invoiceId === "string") return { entityType: "Invoice", entityId: r.invoiceId };
    if (typeof r.quotationId === "string") return { entityType: "Quotation", entityId: r.quotationId };
    if (typeof r.purchaseId === "string") return { entityType: "Purchase", entityId: r.purchaseId };
    if (typeof r.purchaseOrderId === "string") return { entityType: "PurchaseOrder", entityId: r.purchaseOrderId };
    if (typeof r.creditNoteId === "string") return { entityType: "CreditNote", entityId: r.creditNoteId };
    if (typeof r.transferId === "string") return { entityType: "StockTransfer", entityId: r.transferId };
    if (toolName === "create_customer" && typeof r.customerId === "string") return { entityType: "Customer", entityId: r.customerId };
    if (toolName === "create_supplier" && typeof r.supplierId === "string") return { entityType: "Supplier", entityId: r.supplierId };
    if (toolName === "create_product" && typeof r.productId === "string") return { entityType: "Product", entityId: r.productId };
    return { entityType: null, entityId: null };
  } catch {
    return { entityType: null, entityId: null };
  }
}

export type UndoActor = { id: string; username: string };
export type UndoResult = { ok: true; note: string } | { ok: false; error: string };

function fdOf(entries: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) fd.set(k, v);
  return fd;
}

/**
 * Safely undo a single committed MCP write action (must be within the 24h window).
 * Reuses the app's existing void/reverse/delete Server Actions wherever possible so
 * stock, cash/bank balances, ledgers, and audit logs stay 100% consistent.
 */
export async function undoMcpAction(actionId: string, actor: UndoActor): Promise<UndoResult> {
  const row = await prisma.mcpIdempotency.findUnique({ where: { id: actionId } });
  if (!row) return { ok: false, error: "AI action record not found." };
  if (row.status !== "COMPLETED") return { ok: false, error: "Only completed AI actions can be undone." };
  if (row.undoneAt) return { ok: false, error: "This AI action was already undone." };
  if (!isWithinUndoWindow(row.createdAt)) {
    return { ok: false, error: "Undo window expired (older than 24 hours). Reverse it from its normal page." };
  }

  const inferred = inferEntityFromResponse(row.toolName, row.responseJson);
  const entityType = row.entityType ?? inferred.entityType;
  const entityId = row.entityId ?? inferred.entityId;

  if (!entityType || !entityId) {
    return {
      ok: false,
      error: "This older action was recorded before undo tracking was added. Reverse it from its normal page.",
    };
  }
  if (!isUndoableEntityType(entityType)) {
    return {
      ok: false,
      error:
        entityType === "InvoiceVoid"
          ? "A voided invoice cannot be automatically un-voided here."
          : `Undo is not supported for ${entityType}.`,
    };
  }

  // Atomically claim the row BEFORE executing the reversal so two concurrent clicks
  // (or single-undo racing with day-undo) can never reverse the same action twice.
  const claimTime = new Date();
  const claimed = await prisma.mcpIdempotency.updateMany({
    where: { id: row.id, status: "COMPLETED", undoneAt: null },
    data: { undoneAt: claimTime, undoneBy: actor.username, undoNote: "Undoing…" },
  });
  if (claimed.count === 0) {
    return { ok: false, error: "This AI action was already undone." };
  }

  const releaseClaim = async () => {
    await prisma.mcpIdempotency
      .updateMany({
        where: { id: row.id, undoneAt: claimTime },
        data: { undoneAt: null, undoneBy: null, undoNote: null },
      })
      .catch(() => {});
  };

  const fail = async (error: string): Promise<UndoResult> => {
    await releaseClaim();
    return { ok: false, error };
  };

  const reason = `Undone via AI Activity Monitor by ${actor.username}`;
  let undoNote = "";

  try {
    switch (entityType) {
      case "Invoice": {
        const res = await voidInvoice(fdOf({ invoiceId: entityId, reason }));
        if (!res.ok) return await fail(res.error ?? "Could not void invoice.");
        undoNote = "Invoice voided; stock restored and payments reversed.";
        break;
      }
      case "Purchase": {
        const res = await voidPurchase(fdOf({ purchaseId: entityId, reason }));
        if (!res.ok) return await fail(res.error ?? "Could not void purchase.");
        undoNote = "Purchase voided; stock, cost, and money/supplier ledger reversed.";
        break;
      }
      case "Expense": {
        const res = await voidExpense(fdOf({ expenseId: entityId, reason }));
        if (!res.ok) return await fail(res.error ?? "Could not void expense.");
        undoNote = "Expense voided and money movement reversed.";
        break;
      }
      case "Payment": {
        const res = await reverseCustomerPayment(fdOf({ paymentId: entityId, reason }));
        if (!res.ok) return await fail(res.error ?? "Could not reverse customer payment.");
        undoNote = "Customer payment reversed and balance restored.";
        break;
      }
      case "Customer": {
        // Not deleteCustomer: it refuses one with an opening udhaar, which here was
        // typed by the AI and goes with them.
        const res = await prisma.$transaction(async (tx): Promise<{ error: string } | { name: string; openingPaisa: number }> => {
          // FOR UPDATE: a bill or payment being saved for them right now waits, or is seen below.
          await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${entityId} FOR UPDATE`;
          const c = await tx.customer.findUnique({
            where: { id: entityId },
            select: {
              name: true,
              openingBalancePaisa: true,
              _count: { select: { invoices: true, payments: true, creditNotes: true, quotations: true } },
            },
          });
          if (!c) return { error: "That customer was already removed." };
          const has = [
            c._count.invoices ? "bills" : null,
            c._count.payments ? "payments" : null,
            c._count.creditNotes ? "returns" : null,
            c._count.quotations ? "quotations" : null,
          ].filter(Boolean);
          if (has.length) {
            return { error: `${c.name} has ${has.join(", ")} on record now, so adding them can't be undone. Settle what they owe, then hide them on the Customers page.` };
          }
          await tx.customer.delete({ where: { id: entityId } });
          return { name: c.name, openingPaisa: c.openingBalancePaisa };
        }, TX_OPTIONS);
        if ("error" in res) return await fail(res.error);
        const opening = res.openingPaisa ? ` with their opening udhaar of ${formatPKR(res.openingPaisa)}` : "";
        await audit(actor, "MCP_UNDO_CUSTOMER", "Customer", entityId, `[MCP UNDO] Removed customer ${res.name}${opening}`);
        undoNote = `Customer removed${opening}.`;
        break;
      }
      case "Supplier": {
        const res = await deleteSupplier(fdOf({ supplierId: entityId }));
        if (!res.ok) return await fail(res.error ?? "Could not delete supplier.");
        undoNote = (await prisma.supplier.count({ where: { id: entityId } }))
          ? "Supplier hidden, not deleted, because they have purchases or payments."
          : "Supplier removed.";
        break;
      }
      case "Product": {
        const res = await deleteProduct(fdOf({ productId: entityId }));
        if (!res.ok) return await fail(res.error ?? "Could not delete product.");
        undoNote = (await prisma.product.count({ where: { id: entityId } }))
          ? "Product hidden, not deleted, because it has stock or sales history."
          : "Product removed.";
        break;
      }
      case "SupplierLedgerEntry": {
        const entry = await prisma.supplierLedgerEntry.findUnique({
          where: { id: entityId },
          include: { supplier: { select: { name: true } } },
        });
        if (!entry) return await fail("Supplier payment no longer exists.");
        if (entry.direction !== "PAYMENT") return await fail("Only supplier payment entries can be undone here.");
        const closed = await closedPeriodError(entry.date, "This supplier payment");
        if (closed) return await fail(closed);
        await prisma.$transaction(async (tx) => {
          await tx.supplierPaymentAllocation.deleteMany({ where: { entryId: entry.id } });
          await tx.supplierLedgerEntry.delete({ where: { id: entry.id } });
        }, TX_OPTIONS);
        await audit(
          actor,
          "MCP_UNDO_SUPPLIER_PAYMENT",
          "SupplierLedgerEntry",
          entry.id,
          `[MCP UNDO] Reversed supplier payment of ${formatPKR(entry.amountPaisa)} to ${entry.supplier.name}`
        );
        undoNote = `Supplier payment (${formatPKR(entry.amountPaisa)}) reversed and money restored.`;
        break;
      }
      case "Cheque": {
        const chq = await prisma.cheque.findUnique({ where: { id: entityId } });
        if (!chq) return await fail("Cheque no longer exists.");
        if (chq.status !== "PENDING") {
          return await fail(`Cannot undo cheque #${chq.number}: it is already ${chq.status.toLowerCase()}.`);
        }
        const [invLinks, payLinks] = await Promise.all([
          prisma.invoicePayment.count({ where: { chequeId: chq.id } }),
          prisma.payment.count({ where: { chequeId: chq.id } }),
        ]);
        if (invLinks > 0 || payLinks > 0) {
          return await fail(`Cannot undo cheque #${chq.number}: it is linked to a bill or payment.`);
        }
        // Only while it is still pending: someone may have cleared it since it was read.
        const { count } = await prisma.cheque.deleteMany({ where: { id: chq.id, status: "PENDING" } });
        if (count !== 1) return await fail(`Someone else just changed cheque #${chq.number}. Refresh the page.`);
        await audit(
          actor,
          "MCP_UNDO_CHEQUE",
          "Cheque",
          chq.id,
          `[MCP UNDO] Deleted pending cheque #${chq.number} (${chq.bank}, ${formatPKR(chq.amountPaisa)})`
        );
        undoNote = `Pending cheque #${chq.number} deleted.`;
        break;
      }
      case "Quotation": {
        const q = await prisma.quotation.findUnique({ where: { id: entityId } });
        if (!q) return await fail("Quotation no longer exists.");
        if (q.status !== "OPEN") {
          return await fail(`Cannot undo quotation Q-${q.number}: it is already ${q.status.toLowerCase()}.`);
        }
        const { count } = await prisma.quotation.deleteMany({ where: { id: q.id, status: "OPEN" } });
        if (count !== 1) return await fail(`Someone else just changed quotation Q-${q.number}. Refresh the page.`);
        await audit(actor, "MCP_UNDO_QUOTATION", "Quotation", q.id, `[MCP UNDO] Deleted open quotation Q-${q.number}`);
        undoNote = `Open quotation Q-${q.number} deleted.`;
        break;
      }
      case "PurchaseOrder": {
        const po = await prisma.purchaseOrder.findUnique({ where: { id: entityId } });
        if (!po) return await fail("Purchase order no longer exists.");
        if (po.status !== "OPEN") {
          return await fail(`Cannot undo PO-${po.number}: it is already ${po.status.toLowerCase()}.`);
        }
        const { count } = await prisma.purchaseOrder.deleteMany({ where: { id: po.id, status: "OPEN" } });
        if (count !== 1) return await fail(`Someone else just changed PO-${po.number}. Refresh the page.`);
        await audit(actor, "MCP_UNDO_PO", "PurchaseOrder", po.id, `[MCP UNDO] Deleted open purchase order PO-${po.number}`);
        undoNote = `Open purchase order PO-${po.number} deleted.`;
        break;
      }
      case "CreditNote": {
        const cn = await prisma.creditNote.findUnique({
          where: { id: entityId },
          include: {
            items: true,
            movements: { include: { product: { select: { name: true } } } },
            customer: { select: { name: true } },
          },
        });
        if (!cn) return await fail("Return / credit note no longer exists.");
        const closed = await closedPeriodError(cn.date, `Return #${cn.number}`);
        if (closed) return await fail(closed);

        const total = cn.items.reduce((s, it) => s + lineAmount(it.qtyMilli, it.ratePaisa), 0);
        const refused = await prisma.$transaction(async (tx): Promise<string | null> => {
          // Guard against negative stock if returned items were already sold/transferred,
          // with the products held so a sale can't slip in before the delete.
          await lockProducts(tx, cn.movements.map((m) => m.productId));
          // The same item on two lines counts once, with both quantities.
          const back = new Map<string, (typeof cn.movements)[number]>();
          for (const m of cn.movements) {
            const key = locStockKey(m.productId, m.colorId, m.locationId);
            const prev = back.get(key);
            back.set(key, prev ? { ...prev, qtyMilli: prev.qtyMilli + m.qtyMilli } : m);
          }
          for (const m of back.values()) {
            const where = { productId: m.productId, colorId: m.colorId, locationId: m.locationId };
            const sumOf = async (w: object) =>
              (await tx.stockMovement.aggregate({ where: { ...where, ...w }, _sum: { qtyMilli: true } }))._sum.qtyMilli ?? 0;
            const avail = await sumOf({});
            if (avail >= m.qtyMilli) continue;
            // Stock that was already below zero before the return may go back to
            // where it was, but no lower.
            const before = await sumOf({
              createdAt: { lt: m.createdAt },
              OR: [{ creditNoteId: null }, { creditNoteId: { not: cn.id } }],
            });
            if (avail - m.qtyMilli < Math.min(0, before)) {
              return `Cannot undo return #${cn.number}: ${m.product.name} returned stock was already sold or moved (only ${formatQtyUnit(avail, "pcs")} remaining at that location).`;
            }
          }
          await tx.stockMovement.deleteMany({ where: { creditNoteId: cn.id } });
          if (cn.refundMethod === "CASH_REFUND" && total > 0) {
            await tx.moneyMovement.deleteMany({
              where: {
                type: "REFUND",
                amountPaisa: -total,
                note: `Refund on credit note #${cn.number}`,
              },
            });
          }
          await tx.creditNote.delete({ where: { id: cn.id } });
          return null;
        }, TX_OPTIONS);
        if (refused) return await fail(refused);
        await audit(
          actor,
          "MCP_UNDO_RETURN",
          "CreditNote",
          cn.id,
          `[MCP UNDO] Reversed return #${cn.number} (${cn.customer.name}, ${formatPKR(total)})`
        );
        undoNote = `Return #${cn.number} removed; stock and refund reversed.`;
        break;
      }
      case "StockTransfer": {
        const tr = await prisma.stockTransfer.findUnique({
          where: { id: entityId },
          include: {
            fromLocation: { select: { name: true } },
            toLocation: { select: { id: true, name: true } },
            movements: {
              where: { qtyMilli: { gt: 0 } },
              include: { product: { select: { name: true } } },
            },
          },
        });
        if (!tr) return await fail("Stock transfer no longer exists.");
        const prodIds = [...new Set(tr.movements.map((m) => m.productId))];
        const refused = await prisma.$transaction(async (tx): Promise<string | null> => {
          // Checked with the products held, so a sale can't slip in before the delete.
          await lockProducts(tx, prodIds);
          const destStock = await getStockAtLocation(tr.toLocationId, prodIds, tx);
          for (const m of tr.movements) {
            const avail = destStock.byColor.get(stockKey(m.productId, m.colorId)) ?? 0;
            if (avail < m.qtyMilli) {
              return `Cannot undo transfer #${tr.number}: ${tr.toLocation.name} no longer has enough ${m.product.name} (${formatQtyUnit(avail, "pcs")} left).`;
            }
          }
          await tx.stockMovement.deleteMany({ where: { transferId: tr.id } });
          await tx.stockTransfer.delete({ where: { id: tr.id } });
          return null;
        }, TX_OPTIONS);
        if (refused) return await fail(refused);
        await audit(
          actor,
          "MCP_UNDO_TRANSFER",
          "StockTransfer",
          tr.id,
          `[MCP UNDO] Reversed transfer #${tr.number} (${tr.fromLocation.name} -> ${tr.toLocation.name})`
        );
        undoNote = `Transfer #${tr.number} reversed and stock restored to ${tr.fromLocation.name}.`;
        break;
      }
      default:
        return await fail(`Undo is not supported for ${entityType}.`);
    }
  } catch (err) {
    await releaseClaim();
    throw err;
  }

  await prisma.mcpIdempotency
    .update({
      where: { id: row.id },
      data: { undoNote },
    })
    .catch(() => {});

  return { ok: true, note: undoNote };
}

/**
 * Undo ALL undoable MCP write actions for a given day range in reverse chronological
 * order (newest first) so dependent records (e.g., invoice -> quotation, purchase -> PO)
 * unwind cleanly. Non-undoable actions (like InvoiceVoid, StockAdjustment) are skipped.
 */
export async function undoAllMcpActionsInRange(
  from: Date,
  to: Date,
  actor: UndoActor
): Promise<{ undoneCount: number; failedCount: number; errors: string[] }> {
  const rows = await prisma.mcpIdempotency.findMany({
    where: {
      status: "COMPLETED",
      undoneAt: null,
      createdAt: { gte: from, lte: to },
    },
    orderBy: { createdAt: "desc" },
  });

  let undoneCount = 0;
  let failedCount = 0;
  const errors: string[] = [];

  for (const row of rows) {
    const inferred = inferEntityFromResponse(row.toolName, row.responseJson);
    const entityType = row.entityType ?? inferred.entityType;
    const entityId = row.entityId ?? inferred.entityId;
    if (!entityType || !entityId || !isUndoableEntityType(entityType)) {
      continue;
    }
    if (!isWithinUndoWindow(row.createdAt)) {
      failedCount++;
      errors.push(`${toolLabel(row.toolName)}: older than 24-hour undo window`);
      continue;
    }
    const res = await undoMcpAction(row.id, actor);
    if (res.ok) {
      undoneCount++;
    } else {
      failedCount++;
      errors.push(`${toolLabel(row.toolName)}: ${res.error}`);
    }
  }

  return { undoneCount, failedCount, errors };
}
