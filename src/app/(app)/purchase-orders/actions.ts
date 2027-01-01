"use server";

// Purchase orders: a slip given to a vendor saying "I am buying this from you".
// Saving, editing, cancelling or reopening never touches stock, payables or
// cash/bank. Receiving one into stock goes through createPurchase (purchases
// actions), which makes a real purchase and marks the order received.
// Every user with the Purchase Orders switch may make one.

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { SaveRefused, safeAction } from "@/lib/action-errors";
import { TX_OPTIONS } from "@/lib/tx";
import { requirePermApi } from "@/lib/guards";
import { formatPKR, rupeesToPaisa } from "@/lib/money";
import { toMilli } from "@/lib/qty";
import { dateFromInput } from "@/lib/dates";
import { audit } from "@/lib/audit";
import { sumLines } from "@/lib/receivables";
import { poLabel } from "@/lib/purchase-orders";

export type PurchaseOrderResult = { ok: true; id: string; number: number } | { ok: false; error?: string };

const lineSchema = z.object({
  description: z.string().trim().min(1, "Every line needs an item name"),
  unit: z.string().trim().min(1).default("pcs"),
  qty: z.coerce.number().positive("Quantity must be more than 0"),
  rateRs: z.coerce.number().min(0, "Rate can't be negative"),
  productId: z.string().optional(),
  colorId: z.string().optional(),
});

const poSchema = z.object({
  date: z.string().optional(),
  supplierId: z.string().optional(),
  vendorName: z.string().trim().min(1, "Enter the party's name"),
  vendorContact: z.string().optional(),
  vendorPhone: z.string().optional(),
  vendorAddress: z.string().optional(),
  notes: z.string().optional(),
  lines: z.array(lineSchema).min(1, "Add at least one line"),
});

const editSchema = poSchema.extend({ id: z.string().min(1) });

export async function savePurchaseOrder(input: unknown): Promise<PurchaseOrderResult> {
  return safeAction(async () => {
    const user = await requirePermApi("purchaseOrders");
    const editing = typeof input === "object" && input !== null && "id" in input;
    const parsed = (editing ? editSchema : poSchema).safeParse(input);
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const d = parsed.data as z.infer<typeof editSchema>;

    // Lines picked from the products list must still exist, with a valid color.
    const productIds = [...new Set(d.lines.map((l) => l.productId).filter((x): x is string => Boolean(x)))];
    if (productIds.length > 0) {
      const products = await prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, name: true, colors: { select: { colorId: true } } },
      });
      const byId = new Map(products.map((p) => [p.id, p]));
      for (const l of d.lines) {
        if (!l.productId) continue;
        const p = byId.get(l.productId);
        if (!p) return { ok: false, error: `"${l.description}" is no longer in the products list. Pick it again.` };
        if (l.colorId && !p.colors.some((c) => c.colorId === l.colorId)) {
          return { ok: false, error: `${p.name}: that color is not one of its colors.` };
        }
      }
    }
    const supplierId = d.supplierId || null;
    if (supplierId && !(await prisma.supplier.findUnique({ where: { id: supplierId }, select: { id: true } }))) {
      return { ok: false, error: "That supplier no longer exists. Refresh the page." };
    }

    const items = d.lines.map((l, i) => ({
      description: l.description,
      unit: l.unit,
      qtyMilli: toMilli(l.qty),
      ratePaisa: rupeesToPaisa(l.rateRs),
      position: i,
      productId: l.productId || null,
      colorId: (l.productId && l.colorId) || null,
    }));
    const vendor = {
      supplierId,
      vendorName: d.vendorName,
      vendorContact: d.vendorContact?.trim() || null,
      vendorPhone: d.vendorPhone?.trim() || null,
      vendorAddress: d.vendorAddress?.trim() || null,
      notes: d.notes?.trim() || null,
    };
    const date = dateFromInput(d.date);
    const total = sumLines(items);

    if (editing) {
      const old = await prisma.purchaseOrder.findUnique({ where: { id: d.id } });
      if (!old) return { ok: false, error: "Purchase order not found." };
      if (old.status !== "OPEN") {
        return { ok: false, error: `${poLabel(old.number)} is ${old.status.toLowerCase()} and can't be changed. Reopen it first.` };
      }
      await prisma.$transaction(async (tx) => {
        // Still open? It may have been received or cancelled since it was read.
        const { count } = await tx.purchaseOrder.updateMany({ where: { id: old.id, status: "OPEN" }, data: { status: "OPEN" } });
        if (count !== 1) throw new SaveRefused(`Someone else just changed ${poLabel(old.number)}. Refresh the page.`);
        await tx.purchaseOrderItem.deleteMany({ where: { purchaseOrderId: old.id } });
        await tx.purchaseOrder.update({
          where: { id: old.id },
          data: { ...vendor, ...(date ? { date } : {}), items: { create: items } },
        });
      }, TX_OPTIONS);
      await audit(user, "PO_EDIT", "PurchaseOrder", old.id, `Edited ${poLabel(old.number)} (${vendor.vendorName}) — now ${formatPKR(total)}`);
      revalidatePath("/purchase-orders");
      return { ok: true, id: old.id, number: old.number };
    }

    const po = await prisma.purchaseOrder.create({
      data: { ...vendor, createdById: user.id, ...(date ? { date } : {}), items: { create: items } },
    });
    await audit(user, "PO_CREATE", "PurchaseOrder", po.id, `${poLabel(po.number)} to ${vendor.vendorName} — ${formatPKR(total)}`);
    revalidatePath("/purchase-orders");
    return { ok: true, id: po.id, number: po.number };
  }, (error) => ({ ok: false as const, error }));
}

// Open → Cancelled, and back to Open (reopen). Received is reached only by
// receiving the order into stock (a purchase), and an order received that way
// reopens only when its purchase is deleted — otherwise the stock and money
// would stay with no order behind them.
export async function setPurchaseOrderStatus(
  id: string,
  status: "OPEN" | "RECEIVED" | "CANCELLED"
): Promise<{ ok: boolean; error?: string }> {
  return safeAction(async () => {
    const user = await requirePermApi("purchaseOrders");
    const parsed = z.enum(["OPEN", "RECEIVED", "CANCELLED"]).safeParse(status);
    if (!parsed.success) return { ok: false, error: "Unknown status." };
    const po = await prisma.purchaseOrder.findUnique({
      where: { id },
      include: { purchase: { select: { number: true } } },
    });
    if (!po) return { ok: false, error: "Purchase order not found." };
    if (parsed.data === "RECEIVED") {
      return { ok: false, error: `Use "Receive into stock" so ${poLabel(po.number)} adds the stock and records the payment.` };
    }
    if (parsed.data === "OPEN" && po.purchase) {
      return {
        ok: false,
        error: `${poLabel(po.number)} was received as purchase #${po.purchase.number}. Delete that purchase to reopen the order.`,
      };
    }
    if (po.status === parsed.data) return { ok: false, error: `${poLabel(po.number)} is already ${po.status.toLowerCase()}.` };
    if (parsed.data !== "OPEN" && po.status !== "OPEN") {
      return { ok: false, error: `${poLabel(po.number)} is ${po.status.toLowerCase()}. Reopen it first.` };
    }

    const { count } = await prisma.purchaseOrder.updateMany({
      where: { id: po.id, status: po.status },
      data: parsed.data === "OPEN" ? { status: "OPEN", closedAt: null } : { status: parsed.data, closedAt: new Date() },
    });
    if (count !== 1) return { ok: false, error: `Someone else just changed ${poLabel(po.number)}. Refresh the page.` };
    const word = { OPEN: "Reopened", RECEIVED: "Marked received", CANCELLED: "Cancelled" }[parsed.data];
    await audit(user, `PO_${parsed.data}`, "PurchaseOrder", po.id, `${word} ${poLabel(po.number)} (${po.vendorName})`);
    revalidatePath("/purchase-orders");
    return { ok: true };
  }, (error) => ({ ok: false, error }));
}
