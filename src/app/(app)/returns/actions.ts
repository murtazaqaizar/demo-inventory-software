"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireMoneyAccountId } from "@/lib/money-accounts";
import { safeAction } from "@/lib/action-errors";
import { TX_OPTIONS } from "@/lib/tx";
import { requirePermApi } from "@/lib/guards";
import { rupeesToPaisa, formatPKR } from "@/lib/money";
import { PRODUCT_INCLUDE, unitsById } from "@/lib/products";
import { colorsOf, lineColorError } from "@/lib/variants";
import { PIECE, lineAmount, qtyError, toMilli, unitOf } from "@/lib/qty";
import { SHOP_LOCATION_ID } from "@/lib/locations";
import { audit } from "@/lib/audit";
import { lockBill } from "@/lib/billing-effects";
import { docTotal, lineTotal, sumLines } from "@/lib/receivables";
import { itemKey, lockCustomer, returnBillError, returnCreditError, returnQtyProblem, soldCosts, walkInCreditError } from "@/lib/returns";

export type ReturnResult =
  | { ok: true; creditNoteId: string; number: number }
  // `moreThanSold`: more is coming back than the customer's bills show; the form
  // shows it and sends again with confirmMoreThanSold.
  | { ok: false; error?: string; moreThanSold?: string };

/**
 * This customer's bills that still stand, newest first, to return goods against.
 * `rates`: product id → what one unit was charged in rupees, after the bill's
 * discount, to fill in the rate. Left out when the bill has it at several rates.
 */
export async function getReturnBills(customerId: string): Promise<{ id: string; label: string; rates: Record<string, number> }[]> {
  await requirePermApi("returns");
  const bills = await prisma.invoice.findMany({
    where: { customerId, status: "ACTIVE" },
    orderBy: [{ date: "desc" }, { number: "desc" }],
    take: 100,
    include: { items: true },
  });
  return bills.map((b) => {
    const before = sumLines(b.items);
    const share = before > 0 ? docTotal(b) / before : 1;
    const rates: Record<string, number> = {};
    for (const productId of new Set(b.items.flatMap((i) => (i.productId && lineTotal(i) > 0 ? [i.productId] : [])))) {
      const charged = b.items.filter((i) => i.productId === productId && !i.isSample);
      // Rounded down, so bringing everything back never comes to more than the bill.
      if (charged.every((i) => i.ratePaisa === charged[0].ratePaisa)) rates[productId] = Math.floor(charged[0].ratePaisa * share + 1e-6) / 100;
    }
    return { id: b.id, label: `#${b.number} · ${b.date.toLocaleDateString("en-PK")} · ${formatPKR(docTotal(b))}`, rates };
  });
}

// Stock line (productId set): goods come back onto the shelf, in the product's unit.
// Custom line (productId blank): credits a free-text bill line — money only, never stock.
const itemSchema = z.object({
  productId: z.string().optional(),
  description: z.string().trim().max(120).optional(),
  unitId: z.string().optional(), // custom lines only (a Unit id); stock lines use the product's
  colorId: z.string().optional(), // required when the product has colors (one of them)
  qty: z.coerce.number().positive("Quantity must be more than zero"),
  rateRs: z.coerce.number().min(0).default(0),
  costRs: z.coerce.number().min(0).optional(), // custom lines only; blank = the cost on their bill
});

const schema = z.object({
  customerId: z.string().min(1),
  invoiceId: z.string().optional(),
  refundMethod: z.enum(["CREDIT_TO_ACCOUNT", "CASH_REFUND"]).default("CREDIT_TO_ACCOUNT"),
  reason: z.string().optional(),
  // Where the returned goods go back in (client C). Blank = Shop.
  locationId: z.string().optional(),
  confirmMoreThanSold: z.boolean().default(false),
  items: z.array(itemSchema).min(1, "Add at least one line"),
});

// A return puts goods back into stock AND settles the money — either as credit on the
// customer's account or a cash refund (improvement 3). Previously stock moved but the
// ledger was left wrong.
export async function createReturn(input: unknown): Promise<ReturnResult> {
  return safeAction(async () => {
    const user = await requirePermApi("returns");
    const parsed = schema.safeParse(input);
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const d = parsed.data;

    const ids = d.items.map((i) => i.productId).filter((id): id is string => Boolean(id));
    const [products, customUnits] = await Promise.all([
      prisma.product.findMany({ where: { id: { in: ids } }, include: PRODUCT_INCLUDE }),
      unitsById(d.items.map((i) => i.unitId).filter((id): id is string => Boolean(id))),
    ]);
    const byId = new Map(products.map((p) => [p.id, p]));

    const customer = await prisma.customer.findUnique({ where: { id: d.customerId } });
    if (!customer) return { ok: false, error: "Customer not found." };
    const location = await prisma.location.findUnique({
      where: { id: d.locationId || SHOP_LOCATION_ID },
      select: { id: true, name: true },
    });
    if (!location) return { ok: false, error: "That stock location no longer exists. Refresh the page." };

    const sold = await soldCosts(prisma, d.customerId, d.invoiceId, {
      productIds: ids,
      descriptions: d.items.filter((i) => !i.productId && i.description).map((i) => i.description!),
    });

    type Line = {
      productId: string | null;
      description: string | null;
      unit: string; // short label snapshot
      qtyMilli: number;
      colorId: string | null;
      ratePaisa: number;
      unitCostPaisa: number;
    };
    const lines: Line[] = [];
    for (const it of d.items) {
      const qtyMilli = toMilli(it.qty);
      if (it.productId) {
        const product = byId.get(it.productId);
        if (!product) return { ok: false, error: "Unknown product on a line." };
        const unit = unitOf(product);
        const e = qtyError(qtyMilli, unit);
        if (e) return { ok: false, error: `${product.name}: ${e}` };
        const colorId = it.colorId || null;
        const ce = lineColorError(product.name, colorsOf(product).map((c) => c.id), colorId);
        if (ce) return { ok: false, error: ce };
        lines.push({
          productId: product.id,
          description: null,
          unit: unit.short,
          qtyMilli,
          colorId,
          ratePaisa: rupeesToPaisa(it.rateRs),
          unitCostPaisa: sold.byProduct.get(product.id) ?? product.latestCostPaisa,
        });
      } else {
        if (!it.description) return { ok: false, error: "A custom item needs a name." };
        const unit = (it.unitId && customUnits.get(it.unitId)) || PIECE;
        const e = qtyError(qtyMilli, unit);
        if (e) return { ok: false, error: `${it.description}: ${e}` };
        lines.push({
          productId: null,
          description: it.description,
          unit: unit.short,
          qtyMilli,
          colorId: null,
          ratePaisa: rupeesToPaisa(it.rateRs),
          unitCostPaisa: it.costRs !== undefined ? rupeesToPaisa(it.costRs) : (sold.byDescription.get(itemKey(it.description)) ?? 0),
        });
      }
    }
    const total = lines.reduce((s, l) => s + lineAmount(l.qtyMilli, l.ratePaisa), 0);
    const walkInError = walkInCreditError(customer.isCashCustomer, d.refundMethod, total);
    if (walkInError) return { ok: false, error: walkInError };

    type Saved = { id: string; number: number; confirmed: boolean };
    type Refused = { error?: string; moreThanSold?: string };
    const result = await prisma.$transaction(async (tx): Promise<Saved | Refused> => {
      // Held first, so a void of the same bill or a second return can't slip in
      // between these checks and the save.
      if (d.invoiceId) await lockBill(tx, d.invoiceId);
      await lockCustomer(tx, d.customerId);
      const billError = await returnBillError(tx, d.customerId, d.invoiceId);
      if (billError) return { error: billError };
      const tooMany = await returnQtyProblem(
        tx,
        d.customerId,
        d.invoiceId,
        lines.map((l) => ({ ...l, name: l.description ?? byId.get(l.productId!)?.name ?? "Item" }))
      );
      if (tooMany?.error) return { error: tooMany.error };
      const tooMuch = await returnCreditError(tx, d.invoiceId, total);
      if (tooMuch) return { error: tooMuch };
      if (tooMany?.warning && !d.confirmMoreThanSold) return { moreThanSold: tooMany.warning };

      const note = await tx.creditNote.create({
        data: {
          customerId: d.customerId,
          invoiceId: d.invoiceId || null,
          refundMethod: d.refundMethod,
          reason: d.reason || null,
          createdById: user.id,
          items: { create: lines.map((l) => ({ ...l, locationId: location.id })) },
        },
      });

      // Goods come back into stock at the cost they left at. One insert for every
      // line — a create per line is what blew the transaction limit on purchases.
      // Custom lines were never in stock, so only product lines come back.
      const stocked = lines.filter((l): l is Line & { productId: string } => l.productId !== null);
      if (stocked.length > 0) await tx.stockMovement.createMany({
        data: stocked.map((l) => ({
          productId: l.productId,
          type: "RETURN_IN" as const,
          qtyMilli: l.qtyMilli,
          colorId: l.colorId,
          locationId: location.id,
          unitCostPaisa: l.unitCostPaisa,
          reason: `Return — credit note #${note.number}`,
          creditNoteId: note.id,
        })),
      });

      // Cash refund physically pays money out. Account credit just reduces the balance
      // (handled by the receivables engine, no money movement needed).
      if (d.refundMethod === "CASH_REFUND" && total > 0) {
        await tx.moneyMovement.create({
          data: {
            accountId: await requireMoneyAccountId(tx, "CASH"),
            type: "REFUND",
            amountPaisa: -total,
            note: `Refund on credit note #${note.number}`,
          },
        });
      }

      return { id: note.id, number: note.number, confirmed: Boolean(tooMany?.warning) };
    }, TX_OPTIONS);
    if (!("id" in result)) return { ok: false, ...result };

    await audit(
      { id: user.id, username: user.username },
      "RETURN_CREATE",
      "CreditNote",
      result.id,
      `Return #${result.number} from ${customer.name} — ${formatPKR(total)} (${
        d.refundMethod === "CASH_REFUND" ? "cash refund" : "credit to account"
      })${location.id !== SHOP_LOCATION_ID ? `, back into ${location.name}` : ""}${result.confirmed ? ", more than their bills show (confirmed)" : ""}`
    );

    revalidatePath("/returns");
    revalidatePath("/products");
    revalidatePath("/customers");
    revalidatePath("/");
    return { ok: true, creditNoteId: result.id, number: result.number };
}, (error) => ({ ok: false as const, error }));
}
