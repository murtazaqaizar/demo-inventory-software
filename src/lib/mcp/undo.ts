import { prisma } from "@/lib/prisma";
import { TX_OPTIONS } from "@/lib/tx";
import { audit } from "@/lib/audit";
import { formatPKR } from "@/lib/money";
import { lineAmount } from "@/lib/qty";
import { getLocationStockMap } from "@/lib/stock";
import { locStockKey } from "@/lib/locations";
import { voidInvoice } from "@/app/(app)/billing/actions";
import { voidPurchase } from "@/app/(app)/purchases/actions";
import { voidExpense } from "@/app/(app)/expenses/actions";
import { reverseCustomerPayment, deleteCustomer } from "@/app/(app)/customers/actions";
import { deleteSupplier } from "@/app/(app)/suppliers/actions";
import { deleteProduct } from "@/app/(app)/products/actions";

export const MCP_UNDO_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours

export function isWithinUndoWindow(createdAt: Date, nowMs = Date.now()): boolean {
  return nowMs - createdAt.getTime() <= MCP_UNDO_WINDOW_MS;
}

export function resolveEntityLink(entityType: string | null, entityId: string | null): string | null {
  if (!entityType || !entityId) return null;
  switch (entityType) {
    case "Invoice":
    case "InvoiceVoid":
      return `/billing/${entityId}/print`;
    case "PurchaseVoid":
      return `/purchases/${entityId}`;
    case "ExpenseVoid":
      return `/expenses`;
    case "PaymentReverse":
      return `/customers`;
    case "ChequeStatus":
      return `/cheques`;
    case "StockAdjustment":
      return `/products/${entityId}/ledger`;
    case "MoneyTransfer":
    case "MoneyAccount":
      return `/cash-bank`;
    case "Quotation":
      return `/quotations/${entityId}/print`;
    case "Purchase":
      return `/purchases/${entityId}`;
    case "PurchaseOrder":
      return `/purchase-orders/${entityId}/print`;
    case "StockTransfer":
      return `/transfers/${entityId}`;
    case "Customer":
      return `/customers/${entityId}`;
    case "Supplier":
      return `/suppliers/${entityId}`;
    case "Product":
      return `/products/${entityId}/ledger`;
    case "Expense":
      return `/expenses`;
    case "Cheque":
      return `/cheques`;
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

  const reason = `Undone via AI Activity Monitor by ${actor.username}`;
  let undoNote = "";

  switch (entityType) {
    case "Invoice": {
      const res = await voidInvoice(fdOf({ invoiceId: entityId, reason }));
      if (!res.ok) return { ok: false, error: res.error ?? "Could not void invoice." };
      undoNote = "Invoice voided; stock restored and payments reversed.";
      break;
    }
    case "Purchase": {
      const res = await voidPurchase(fdOf({ purchaseId: entityId, reason }));
      if (!res.ok) return { ok: false, error: res.error ?? "Could not void purchase." };
      undoNote = "Purchase voided; stock, cost, and money/supplier ledger reversed.";
      break;
    }
    case "Expense": {
      const res = await voidExpense(fdOf({ expenseId: entityId, reason }));
      if (!res.ok) return { ok: false, error: res.error ?? "Could not void expense." };
      undoNote = "Expense voided and money movement reversed.";
      break;
    }
    case "Payment": {
      const res = await reverseCustomerPayment(fdOf({ paymentId: entityId, reason }));
      if (!res.ok) return { ok: false, error: res.error ?? "Could not reverse customer payment." };
      undoNote = "Customer payment reversed and balance restored.";
      break;
    }
    case "Customer": {
      const res = await deleteCustomer(fdOf({ customerId: entityId }));
      if (!res.ok) return { ok: false, error: res.error ?? "Could not delete customer." };
      undoNote = "Customer removed.";
      break;
    }
    case "Supplier": {
      const res = await deleteSupplier(fdOf({ supplierId: entityId }));
      if (!res.ok) return { ok: false, error: res.error ?? "Could not delete supplier." };
      undoNote = "Supplier removed.";
      break;
    }
    case "Product": {
      const res = await deleteProduct(fdOf({ productId: entityId }));
      if (!res.ok) return { ok: false, error: res.error ?? "Could not delete product." };
      undoNote = "Product removed.";
      break;
    }
    case "SupplierLedgerEntry": {
      const entry = await prisma.supplierLedgerEntry.findUnique({
        where: { id: entityId },
        include: { supplier: { select: { name: true } } },
      });
      if (!entry) return { ok: false, error: "Supplier payment no longer exists." };
      if (entry.direction !== "PAYMENT") return { ok: false, error: "Only supplier payment entries can be undone here." };
      await prisma.$transaction(async (tx) => {
        await tx.supplierPaymentAllocation.deleteMany({ where: { entryId: entry.id } });
        // Deleting SupplierLedgerEntry cascades linked MoneyMovement rows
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
      if (!chq) return { ok: false, error: "Cheque no longer exists." };
      if (chq.status !== "PENDING") {
        return { ok: false, error: `Cannot undo cheque #${chq.number}: it is already ${chq.status.toLowerCase()}.` };
      }
      await prisma.cheque.delete({ where: { id: chq.id } });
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
      if (!q) return { ok: false, error: "Quotation no longer exists." };
      if (q.status !== "OPEN") {
        return { ok: false, error: `Cannot undo quotation Q-${q.number}: it is already ${q.status.toLowerCase()}.` };
      }
      await prisma.quotation.delete({ where: { id: q.id } });
      await audit(actor, "MCP_UNDO_QUOTATION", "Quotation", q.id, `[MCP UNDO] Deleted open quotation Q-${q.number}`);
      undoNote = `Open quotation Q-${q.number} deleted.`;
      break;
    }
    case "PurchaseOrder": {
      const po = await prisma.purchaseOrder.findUnique({ where: { id: entityId } });
      if (!po) return { ok: false, error: "Purchase order no longer exists." };
      if (po.status !== "OPEN") {
        return { ok: false, error: `Cannot undo PO-${po.number}: it is already ${po.status.toLowerCase()}.` };
      }
      await prisma.purchaseOrder.delete({ where: { id: po.id } });
      await audit(actor, "MCP_UNDO_PO", "PurchaseOrder", po.id, `[MCP UNDO] Deleted open purchase order PO-${po.number}`);
      undoNote = `Open purchase order PO-${po.number} deleted.`;
      break;
    }
    case "CreditNote": {
      const cn = await prisma.creditNote.findUnique({
        where: { id: entityId },
        include: { items: true, customer: { select: { name: true } } },
      });
      if (!cn) return { ok: false, error: "Return / credit note no longer exists." };
      const total = cn.items.reduce((s, it) => s + lineAmount(it.qtyMilli, it.ratePaisa), 0);
      await prisma.$transaction(async (tx) => {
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
      }, TX_OPTIONS);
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
          toLocation: { select: { name: true } },
          movements: {
            where: { qtyMilli: { gt: 0 } },
            select: { productId: true, colorId: true, qtyMilli: true, product: { select: { name: true } } },
          },
        },
      });
      if (!tr) return { ok: false, error: "Stock transfer no longer exists." };
      // Guard against negative stock at destination if goods were already sold/moved out.
      const prodIds = [...new Set(tr.movements.map((m) => m.productId))];
      if (prodIds.length > 0) {
        const locStock = await getLocationStockMap(prodIds);
        for (const m of tr.movements) {
          const avail = locStock.get(locStockKey(m.productId, m.colorId, tr.toLocationId)) ?? 0;
          if (avail < m.qtyMilli) {
            return {
              ok: false,
              error: `Cannot undo transfer #${tr.number}: ${m.product.name} no longer has enough stock in ${tr.toLocation.name}.`,
            };
          }
        }
      }
      await prisma.$transaction(async (tx) => {
        await tx.stockMovement.deleteMany({ where: { transferId: tr.id } });
        await tx.stockTransfer.delete({ where: { id: tr.id } });
      }, TX_OPTIONS);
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
      return { ok: false, error: entityType === "InvoiceVoid" ? "A voided invoice cannot be automatically un-voided here." : `Undo is not supported for ${entityType}.` };
  }

  await prisma.mcpIdempotency.update({
    where: { id: row.id },
    data: {
      undoneAt: new Date(),
      undoneBy: actor.username,
      undoNote,
    },
  });

  return { ok: true, note: undoNote };
}

/**
 * Undo ALL undoable MCP write actions for a given day range in reverse chronological
 * order (newest first) so dependent records (e.g., invoice -> quotation, purchase -> PO)
 * unwind cleanly.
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
