"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { SaveRefused, safeAction } from "@/lib/action-errors";
import { TX_OPTIONS } from "@/lib/tx";
import { requirePermApi } from "@/lib/guards";
import { formatPKR, rupeesToPaisa } from "@/lib/money";
import {
  allocateLandedCost,
  applyAverageCost,
  applyPurchaseEffects,
  costLines,
  purchaseVoidBlocker,
  reversePurchaseEffects,
  trimSupplierLinks,
  soldAlreadyError,
  stockDelta,
  voidPurchaseEffects,
} from "@/lib/purchasing";
import { SHOP_LOCATION_ID } from "@/lib/locations";
import { lockProducts } from "@/lib/stock-lock";
import { closedPeriodError } from "@/lib/period";
import { isToday } from "@/lib/dates";
import { audit } from "@/lib/audit";
import { pickMoneyAccountId } from "@/lib/money-accounts";
import { poLabel } from "@/lib/purchase-orders";
import { getCreditPurchases } from "@/lib/suppliers";
import { PRODUCT_INCLUDE } from "@/lib/products";
import { colorsOf, lineColorError } from "@/lib/variants";
import { qtyError, toMilli, unitOf } from "@/lib/qty";

// `purchaseId` is returned on create so the form can send you straight to the
// new purchase's detail page instead of back to the list.
export type ActionResult = {
  ok: boolean;
  error?: string;
  message?: string;
  purchaseId?: string;
  alreadyPaid?: string; // a question: save again with confirmPaid to go ahead
};

const itemSchema = z.object({
  productId: z.string().min(1),
  qty: z.coerce.number().positive("Quantity must be more than zero"), // in the product's unit
  colorId: z.string().optional(), // required when the product has colors (one of them)
  unitCostRs: z.coerce.number().min(0),
});

const purchaseSchema = z.object({
  supplierId: z.string().optional(),
  isImport: z.coerce.boolean().default(false),
  // How the goods were paid for (client request 2026-12-08). NONE is only for
  // editing an old purchase from before money was tracked: it keeps it that way.
  paidBy: z.enum(["CASH", "BANK", "CREDIT", "NONE"]).default("CASH"),
  // Which Cash / Bank / wallet account it came out of (client request
  // 2026-12-18). Blank = the main one of that kind.
  paidFromAccountId: z.string().optional(),
  // Receiving a purchase order into stock (client request 2026-12-08).
  purchaseOrderId: z.string().optional(),
  freightRs: z.coerce.number().min(0).default(0),
  dutyRs: z.coerce.number().min(0).default(0),
  clearingRs: z.coerce.number().min(0).default(0),
  transportRs: z.coerce.number().min(0).default(0),
  notes: z.string().optional(),
  // Where the goods arrive (client C). Blank = Shop.
  locationId: z.string().optional(),
  // Bought for an outside sale (client request 2026-12-10): no stock, no cost change.
  noStock: z.boolean().default(false),
  items: z.array(itemSchema).min(1, "Add at least one line"),
});

async function resolveLocation(locationId: string | undefined) {
  return prisma.location.findUnique({ where: { id: locationId || SHOP_LOCATION_ID }, select: { id: true, name: true } });
}

const editPurchaseSchema = purchaseSchema.extend({
  purchaseId: z.string().min(1),
  // The person saw that the supplier was already paid for this purchase.
  confirmPaid: z.boolean().default(false),
});

async function paymentFields(
  tx: Parameters<typeof pickMoneyAccountId>[0],
  paidBy: "CASH" | "BANK" | "CREDIT" | "NONE",
  accountId: string | undefined,
  keepId?: string | null // the account an edited purchase was paid from
) {
  const paidFrom = paidBy === "CASH" || paidBy === "BANK" ? paidBy : null;
  return {
    onCredit: paidBy === "CREDIT",
    paidFrom,
    // Checked (in use, right kind) and kept, so an edit or void puts the money
    // back into the same account.
    paidFromAccountId: paidFrom ? await pickMoneyAccountId(tx, paidFrom, accountId, keepId) : null,
  };
}

const PAID_WORD = { CASH: "paid from cash", BANK: "paid from bank", CREDIT: "on credit", NONE: "payment not recorded" } as const;

// Landed-cost extras (spec feature 8), allocated across lines BY VALUE.
function computeLines(d: z.infer<typeof purchaseSchema>) {
  const extrasPaisa =
    rupeesToPaisa(d.freightRs) +
    rupeesToPaisa(d.dutyRs) +
    rupeesToPaisa(d.clearingRs) +
    rupeesToPaisa(d.transportRs);

  return allocateLandedCost(
    d.items.map((it) => ({
      productId: it.productId,
      qtyMilli: toMilli(it.qty),
      colorId: it.colorId || null,
      supplierUnitCostPaisa: rupeesToPaisa(it.unitCostRs),
    })),
    extrasPaisa
  );
}

// Each line's quantity must suit its product's unit (whole numbers unless the unit
// allows decimals, up to 3), and its color must be one of the product's colors (or
// absent when it has none). Returns an error message naming the product, or null.
async function lineUnitError(items: { productId: string; qty: number; colorId?: string }[]): Promise<string | null> {
  const products = await prisma.product.findMany({
    where: { id: { in: items.map((i) => i.productId) } },
    select: { id: true, name: true, ...PRODUCT_INCLUDE },
  });
  const byId = new Map(products.map((p) => [p.id, p]));
  for (const it of items) {
    const p = byId.get(it.productId);
    if (!p) return "A product on this purchase no longer exists";
    const e = qtyError(toMilli(it.qty), unitOf(p));
    if (e) return `${p.name}: ${e}`;
    const ce = lineColorError(p.name, colorsOf(p).map((c) => c.id), it.colorId || null);
    if (ce) return ce;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export async function createPurchase(input: unknown): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("purchaseAdd"); // also covers receiving a purchase order
    const parsed = purchaseSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    }
    const d = parsed.data;

    if (d.paidBy === "NONE") return { ok: false, error: "Choose how this purchase was paid: cash, bank or on credit." };
    if (d.paidBy === "CREDIT" && !d.supplierId) {
      return { ok: false, error: "Credit purchases need a supplier." };
    }
    const unitErr = await lineUnitError(d.items);
    if (unitErr) return { ok: false, error: unitErr };
    const location = await resolveLocation(d.locationId);
    if (!location) return { ok: false, error: "That stock location no longer exists. Refresh the page." };

    const po = d.purchaseOrderId
      ? await prisma.purchaseOrder.findUnique({ where: { id: d.purchaseOrderId }, select: { id: true, number: true, status: true } })
      : null;
    if (d.purchaseOrderId && !po) return { ok: false, error: "That purchase order no longer exists." };
    if (po && po.status !== "OPEN") {
      return { ok: false, error: `${poLabel(po.number)} is already ${po.status.toLowerCase()}.` };
    }

    const { lines: computed, totalValuePaisa: totalValue } = computeLines(d);
    const closed = await closedPeriodError(new Date(), "A purchase");
    if (closed) return { ok: false, error: closed };

    const created = await prisma.$transaction(async (tx) => {
      const purchase = await tx.purchase.create({
        data: {
          supplierId: d.supplierId || null,
          isImport: d.isImport,
          ...(await paymentFields(tx, d.paidBy, d.paidFromAccountId)),
          freightPaisa: rupeesToPaisa(d.freightRs),
          dutyPaisa: rupeesToPaisa(d.dutyRs),
          clearingPaisa: rupeesToPaisa(d.clearingRs),
          transportPaisa: rupeesToPaisa(d.transportRs),
          notes: d.notes || (po ? `From ${poLabel(po.number)}` : null),
          noStock: d.noStock,
        },
      });

      // Average cost first: it reads the units on hand before this purchase adds any.
      // Goods that never enter stock leave the average alone.
      if (!d.noStock) await applyAverageCost(tx, [], costLines(computed));
      await applyPurchaseEffects(tx, purchase, computed, totalValue, location.id);
      if (po) {
        // Guarded on OPEN so two people receiving the same order can't both win.
        const moved = await tx.purchaseOrder.updateMany({
          where: { id: po.id, status: "OPEN" },
          data: { status: "RECEIVED", closedAt: new Date(), purchaseId: purchase.id },
        });
        if (moved.count !== 1) throw new SaveRefused(`${poLabel(po.number)} was received by someone else just now.`);
      }
      return purchase;
    }, TX_OPTIONS);

    await audit(
      { id: user.id, username: user.username },
      "PURCHASE_CREATE",
      "Purchase",
      created.id,
      `Recorded purchase #${created.number} — ${computed.length} line(s), goods value ${formatPKR(totalValue)}, ${PAID_WORD[d.paidBy]}` +
        (d.noStock ? ", not added to stock (outside sale)" : location.id !== SHOP_LOCATION_ID ? `, received into ${location.name}` : "") +
        (po ? `, from ${poLabel(po.number)}` : "")
    );

    revalidatePath("/purchases");
    revalidatePath("/products");
    revalidatePath("/suppliers");
    revalidatePath("/cash-bank");
    revalidatePath("/purchase-orders");
    return { ok: true, purchaseId: created.id };
}, (error) => ({ ok: false, error }));
}

const CHANGED = "Someone else just changed this purchase. Refresh the page and try again.";
const lineIds = (items: { id: string }[]) => items.map((it) => it.id).sort().join();

// Edit = reverse the old effects and re-apply the new ones in one transaction,
// so stock, landed cost and the payable all end up matching the corrected entry.
export async function updatePurchase(input: unknown): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("purchaseEdit");
    const parsed = editPurchaseSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    }
    const d = parsed.data;

    if (d.paidBy === "CREDIT" && !d.supplierId) {
      return { ok: false, error: "Credit purchases need a supplier." };
    }
    const unitErr = await lineUnitError(d.items);
    if (unitErr) return { ok: false, error: unitErr };

    const existing = await prisma.purchase.findUnique({
      where: { id: d.purchaseId },
      include: { items: true },
    });
    if (!existing) return { ok: false, error: "Purchase not found" };
    if (existing.status === "VOIDED") return { ok: false, error: "A voided purchase cannot be edited." };
    // Like bills: free to change only on the day it was entered (accounting P1).
    if (!isToday(existing.createdAt)) {
      return { ok: false, error: `Purchase #${existing.number} was entered on another day. Void it and enter it again instead of editing.` };
    }
    const closedErr = await closedPeriodError(existing.date, `Purchase #${existing.number}`);
    if (closedErr) return { ok: false, error: closedErr };
    if (d.paidBy === "NONE" && (existing.onCredit || existing.paidFrom)) {
      return { ok: false, error: "Choose how this purchase was paid: cash, bank or on credit." };
    }

    // Paid to the supplier once already: taking it from cash or bank pays it twice.
    if (existing.onCredit && existing.supplierId && (d.paidBy === "CASH" || d.paidBy === "BANK") && !d.confirmPaid) {
      const row = (await getCreditPurchases(existing.supplierId)).find((p) => p.id === existing.id);
      if (row && row.paidPaisa > 0) {
        return {
          ok: false,
          alreadyPaid: `You have already paid the supplier ${formatPKR(row.paidPaisa)} for this purchase. If you save it as paid by ${d.paidBy === "CASH" ? "cash" : "bank"}, the full amount goes out again and the earlier payment becomes an advance with them.`,
        };
      }
    }

    const location = await resolveLocation(d.locationId);
    if (!location) return { ok: false, error: "That stock location no longer exists. Refresh the page." };
    const { lines: computed, totalValuePaisa: totalValue } = computeLines(d);

    const refused = await prisma.$transaction(async (tx) => {
      // Checked with the products held, so a sale can't slip in before the save.
      await lockProducts(tx, [...existing.items, ...computed].map((l) => l.productId));
      // Held too, so a supplier payment can't be put against it halfway through.
      await tx.$queryRaw`SELECT "id" FROM "Purchase" WHERE "id" = ${existing.id} FOR UPDATE`;
      // Every edit writes new lines, so different ids mean someone else just saved it.
      // Only this copy is used from here on: the one read above may be half old, half
      // new (its supplier and its lines are read one after the other).
      const was = await tx.purchase.findUnique({ where: { id: existing.id }, include: { items: true } });
      if (was?.status !== "ACTIVE" || lineIds(was.items) !== lineIds(existing.items)) return CHANGED;
      const closedNow = await closedPeriodError(was.date, `Purchase #${was.number}`, tx);
      if (closedNow) return closedNow;
      // Paid to the supplier after the question above was answered: ask again.
      if (was.onCredit && (d.paidBy === "CASH" || d.paidBy === "BANK") && !d.confirmPaid) {
        const paidNow = await tx.supplierPaymentAllocation.count({ where: { purchaseId: was.id } });
        if (paidNow > 0) return "A payment to the supplier was just put against this purchase. Save again to see it.";
      }
      // Old lines come out of where they were received; new lines go into `location`.
      // A no-stock purchase (before or after) has no stock on that side.
      const delta = stockDelta(was.noStock ? [] : was.items, d.noStock ? [] : computed, location.id);
      const sold = await soldAlreadyError(tx, delta);
      if (sold) return sold;

      // Take the old lines out of the average and put the new ones in, before the
      // stock rows change (applyAverageCost reads units on hand).
      await applyAverageCost(
        tx,
        was.noStock ? [] : costLines(was.items),
        d.noStock ? [] : costLines(computed),
        was
      );
      await reversePurchaseEffects(tx, was);
      // A payment made against this purchase belongs to the supplier who was paid.
      // Moved to another supplier, or no longer on credit, it goes back to being
      // that supplier's advance instead of counting as paid here.
      if (was.supplierId !== (d.supplierId || null) || d.paidBy !== "CREDIT") {
        await tx.supplierPaymentAllocation.deleteMany({ where: { purchaseId: was.id } });
      } else {
        await trimSupplierLinks(tx, was.id, totalValue);
      }

      const purchase = await tx.purchase.update({
        where: { id: d.purchaseId },
        data: {
          supplierId: d.supplierId || null,
          isImport: d.isImport,
          ...(await paymentFields(tx, d.paidBy, d.paidFromAccountId, was.paidFromAccountId)),
          freightPaisa: rupeesToPaisa(d.freightRs),
          dutyPaisa: rupeesToPaisa(d.dutyRs),
          clearingPaisa: rupeesToPaisa(d.clearingRs),
          transportPaisa: rupeesToPaisa(d.transportRs),
          notes: d.notes || null,
          noStock: d.noStock,
        },
      });

      await applyPurchaseEffects(tx, purchase, computed, totalValue, location.id);
      return null;
    }, TX_OPTIONS);
    if (refused) return { ok: false, error: refused };

    await audit(
      { id: user.id, username: user.username },
      "PURCHASE_EDIT",
      "Purchase",
      d.purchaseId,
      `Edited purchase #${existing.number} — now ${computed.length} line(s), goods value ${formatPKR(totalValue)}, ${PAID_WORD[d.paidBy]}` +
        (d.noStock ? ", not added to stock (outside sale)" : "")
    );

    revalidatePath("/purchases");
    revalidatePath(`/purchases/${d.purchaseId}`);
    revalidatePath("/products");
    revalidatePath("/suppliers");
    revalidatePath("/reports");
    revalidatePath("/cash-bank");
    return { ok: true, purchaseId: d.purchaseId };
}, (error) => ({ ok: false, error }));
}

// Void (accounting P1): the purchase stays on record, marked VOIDED, and reversing
// entries take its stock back out and cancel its supplier charge. Nothing is
// deleted. Refused when those goods are already sold, or the books are closed.
export async function voidPurchase(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("purchaseVoid");
    const purchaseId = String(formData.get("purchaseId") ?? "");
    const reason = String(formData.get("reason") ?? "").trim();
    if (!purchaseId) return { ok: false, error: "Missing purchase" };
    if (!reason) return { ok: false, error: "Give a reason for voiding." };

    const seen = await prisma.purchase.findUnique({
      where: { id: purchaseId },
      include: { items: true },
    });
    if (!seen) return { ok: false, error: "Purchase not found" };
    if (seen.status === "VOIDED") return { ok: false, error: "Already voided" };

    const voided = await prisma.$transaction(async (tx) => {
      // Checked with the products held, so neither a sale nor a second void of the
      // same purchase can slip in before the save.
      await lockProducts(tx, seen.items.map((it) => it.productId));
      await tx.$queryRaw`SELECT "id" FROM "Purchase" WHERE "id" = ${purchaseId} FOR UPDATE`;
      // Only this copy is used from here on. The one read above may be half old, half
      // new (its supplier and its lines are read one after the other), and would then
      // take the charge off the wrong supplier.
      const purchase = await tx.purchase.findUnique({ where: { id: purchaseId }, include: { items: true, supplier: true } });
      if (purchase?.status !== "ACTIVE") return "Already voided";
      // An edit writes new lines: voiding the ones read above would reverse the old purchase.
      if (lineIds(purchase.items) !== lineIds(seen.items)) return CHANGED;
      const refused = await purchaseVoidBlocker(tx, purchase);
      if (refused) return refused;

      if (!purchase.noStock) await applyAverageCost(tx, costLines(purchase.items), [], purchase);
      // Stock back out of where it was received, the supplier charge and any
      // cash/bank payment reversed, and a purchase order it came from re-opened.
      await voidPurchaseEffects(tx, purchase, reason);
      return purchase;
    }, TX_OPTIONS);
    if (typeof voided === "string") return { ok: false, error: voided };

    await audit(
      { id: user.id, username: user.username },
      "PURCHASE_VOID",
      "Purchase",
      purchaseId,
      `Voided purchase #${voided.number} (${voided.supplier?.name ?? "cash purchase"}) — ${reason}`
    );

    revalidatePath("/purchases");
    revalidatePath(`/purchases/${purchaseId}`);
    revalidatePath("/products");
    revalidatePath("/suppliers");
    revalidatePath("/reports");
    revalidatePath("/cash-bank");
    revalidatePath("/purchase-orders");
    return { ok: true, message: "Purchase voided: its stock, supplier charge and any cash/bank payment are reversed." };
}, (error) => ({ ok: false, error }));
}
