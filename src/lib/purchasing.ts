// Purchasing domain logic (spec features 7-10).
//
// `allocateLandedCost` is pure. The apply/reverse pair below is the single place
// that knows what a purchase writes to the rest of the system — line items,
// stock-in movements and the supplier payable — so create, edit and delete all
// stay in step. Both take a transaction client, which also lets the verify
// script exercise the real shipped code inside a rolled-back transaction.

import { Prisma } from "@/generated/prisma/client";
import { MILLI, lineAmount } from "@/lib/qty";
import { requireMoneyAccountId } from "@/lib/money-accounts";
import { SHOP_LOCATION_ID, locStockKey } from "@/lib/locations";
import { closedPeriodError } from "@/lib/period";
import { lockProducts } from "@/lib/stock-lock";

type Tx = Prisma.TransactionClient;

export type PurchaseLineInput = {
  productId: string;
  qtyMilli: number; // thousandths of the product unit (src/lib/qty.ts)
  colorId: string | null; // the color variant received, when the product has colors
  supplierUnitCostPaisa: number; // per one unit
};

export type AllocatedLine = PurchaseLineInput & {
  lineValuePaisa: number;
  landedUnitCostPaisa: number;
};

export function allocateLandedCost(
  lines: PurchaseLineInput[],
  extrasPaisa: number
): { lines: AllocatedLine[]; totalValuePaisa: number } {
  const withValue = lines.map((l) => ({
    ...l,
    lineValuePaisa: lineAmount(l.qtyMilli, l.supplierUnitCostPaisa),
  }));
  const totalValuePaisa = withValue.reduce((s, l) => s + l.lineValuePaisa, 0);

  const allocated = withValue.map((l) => {
    const share =
      totalValuePaisa > 0
        ? Math.round((extrasPaisa * l.lineValuePaisa) / totalValuePaisa)
        : Math.round(extrasPaisa / withValue.length);
    const landedUnitCostPaisa =
      l.supplierUnitCostPaisa + (l.qtyMilli > 0 ? Math.round((share * MILLI) / l.qtyMilli) : 0);
    return { ...l, landedUnitCostPaisa };
  });

  return { lines: allocated, totalValuePaisa };
}

// ---------------------------------------------------------------------------
// Effects of a purchase on stock, cost and payables
// ---------------------------------------------------------------------------

// Weighted average cost (accounting P10, IAS 2). A product's cost
// (`latestCostPaisa`, the field every sale reads) is the average cost of the
// units on hand: receiving units at a different cost moves the average in
// proportion; selling never changes it. This only runs when a purchase is
// entered, edited (same day) or voided — existing costs and past bills are never
// recalculated.
//
// `removed` = lines leaving the average (an edited or voided purchase), `added` =
// lines joining it. Units already on hand are read before anything is written.
//
// `purchase` = the one being edited or voided. Some of its goods may be sold by
// now, and a sale leaves the average as it was, so the lines are swapped in the
// pool as it stood before those sales. Against only what is left on the shelf,
// one unsold piece would carry the whole correction (Rs 100 goods "costing" Rs 650).
type CostLine = { productId: string; qtyMilli: number; unitCostPaisa: number };

export async function applyAverageCost(
  tx: Tx,
  removed: CostLine[],
  added: CostLine[],
  purchase?: { id: string; createdAt: Date }
) {
  const ids = [...new Set([...removed, ...added].map((l) => l.productId))];
  if (ids.length === 0) return;
  // Held, so two purchases of one product saved together both count in its average.
  await lockProducts(tx, ids);
  const stock = await tx.stockMovement.groupBy({ by: ["productId"], where: { productId: { in: ids } }, _sum: { qtyMilli: true } });
  const products = await tx.product.findMany({ where: { id: { in: ids } }, select: { id: true, latestCostPaisa: true } });
  const onHand = new Map(stock.map((g) => [g.productId, g._sum.qtyMilli ?? 0]));
  const { sold, costs } = await soldSince(tx, removed.length > 0 ? purchase : undefined, ids);
  const sum = (lines: CostLine[], id: string) => {
    const mine = lines.filter((l) => l.productId === id);
    return { qty: mine.reduce((s, l) => s + l.qtyMilli, 0), value: mine.reduce((s, l) => s + l.qtyMilli * l.unitCostPaisa, 0) };
  };
  const changed: { id: string; avg: number }[] = [];
  for (const p of products) {
    const out = sum(removed, p.id);
    const inn = sum(added, p.id);
    if (out.qty === inn.qty && out.value === inn.value) continue; // same goods, same cost
    // Out and in together, never one after the other: once some of the goods are
    // sold, taking the old lines out first can leave nothing (or less) to average.
    const soldQty = out.qty > 0 ? (sold.get(p.id) ?? 0) : 0;
    // Less than zero when more came back than went out: those goods were not there yet.
    const qty = (onHand.get(p.id) ?? 0) + soldQty;
    const newQty = qty - out.qty + inn.qty;
    const value = qty * p.latestCostPaisa - out.value + inn.value;
    let avg = p.latestCostPaisa;
    // Less in the pool than this purchase brought: it arrived while stock was below
    // zero, so it set the cost by itself and its corrected cost does the same.
    if (qty > 0 && qty >= out.qty && newQty > 0 && Math.round(value / newQty) > 0) avg = Math.round(value / newQty);
    else if (inn.qty > 0) avg = Math.round(inn.value / inn.qty);
    // Other purchases may have come in between those sales, so the pool is not
    // exact: never leave the range of what the goods really cost.
    const known = costs.get(p.id);
    if (soldQty !== 0 && known) {
      const range = [known.min, known.max, p.latestCostPaisa, ...(inn.qty > 0 ? [Math.round(inn.value / inn.qty)] : [])];
      avg = Math.min(Math.max(avg, Math.min(...range)), Math.max(...range));
    }
    if (avg !== p.latestCostPaisa) changed.push({ id: p.id, avg });
  }
  // One statement for every product, never one per line: a write per product is
  // what once pushed purchases past the 5s transaction limit (P2028).
  if (changed.length === 0) return;
  await tx.$executeRaw`
    UPDATE "Product" p SET "latestCostPaisa" = v.cost
    FROM (VALUES ${Prisma.join(changed.map((c) => Prisma.sql`(${c.id}, ${c.avg}::int)`))}) AS v(id, cost)
    WHERE p."id" = v.id
  `;
}

// For an edited or voided purchase, per product: how much was sold (or given out,
// lost) since it was entered, less what came back or was added by hand, and the
// lowest and highest cost of the other goods that came in. Added and taken out by
// hand count alike, so a slip and the entry that undoes it cancel out.
//
// Editing a bill writes its stock rows again with a new time, so a bill counts by
// when the BILL was entered: one from before the purchase sold none of its goods,
// however late it was edited. Goods such a bill gave back when it was voided did
// come in since.
async function soldSince(tx: Tx, purchase: { id: string; createdAt: Date } | undefined, ids: string[]) {
  const sold = new Map<string, number>();
  const costs = new Map<string, { min: number; max: number }>();
  if (!purchase) return { sold, costs };
  const moved = await tx.stockMovement.groupBy({
    by: ["productId"],
    where: {
      productId: { in: ids },
      createdAt: { gte: purchase.createdAt },
      purchaseId: null,
      transferId: null,
      OR: [{ invoiceId: null }, { invoice: { createdAt: { gte: purchase.createdAt } } }, { qtyMilli: { gt: 0 } }],
    },
    _sum: { qtyMilli: true },
  });
  for (const m of moved) sold.set(m.productId, -(m._sum.qtyMilli ?? 0));
  const others = await tx.stockMovement.groupBy({
    by: ["productId"],
    where: {
      productId: { in: ids },
      qtyMilli: { gt: 0 },
      unitCostPaisa: { gt: 0 },
      invoiceId: null,
      creditNoteId: null,
      transferId: null,
      OR: [{ purchaseId: null }, { purchase: { id: { not: purchase.id }, status: "ACTIVE" } }],
    },
    _min: { unitCostPaisa: true },
    _max: { unitCostPaisa: true },
  });
  for (const o of others) costs.set(o.productId, { min: o._min.unitCostPaisa ?? 0, max: o._max.unitCostPaisa ?? 0 });
  return { sold, costs };
}

export const costLines = (lines: { productId: string; qtyMilli: number; landedUnitCostPaisa: number }[]): CostLine[] =>
  lines.map((l) => ({ productId: l.productId, qtyMilli: l.qtyMilli, unitCostPaisa: l.landedUnitCostPaisa }));

// Void a purchase (accounting P1): the purchase and its lines stay on record,
// marked VOIDED; reversing entries take the stock back out (of the location it
// was received into), cancel the supplier charge and put back any cash/bank
// money paid on the spot, so every original row is still there to see. A
// purchase order it was received from goes back to Open.
//
// Supplier payments linked to the purchase stay as they are: its charge now nets
// to zero, so that money becomes free credit with the supplier (getCreditPurchases).
export async function voidPurchaseEffects(
  tx: Tx,
  purchase: {
    id: string;
    number: number;
    supplierId: string | null;
    noStock?: boolean;
    items: { productId: string; colorId: string | null; locationId: string; qtyMilli: number; landedUnitCostPaisa: number }[];
  },
  reason: string
) {
  const note = `Purchase #${purchase.number} voided`;
  // A purchase that never added stock has no stock to take back out.
  if (!purchase.noStock) await tx.stockMovement.createMany({
    data: purchase.items.map((it) => ({
      productId: it.productId,
      type: "ADJUST" as const,
      qtyMilli: -it.qtyMilli,
      colorId: it.colorId,
      locationId: it.locationId,
      unitCostPaisa: it.landedUnitCostPaisa,
      reason: `Purchase #${purchase.number} voided`,
      purchaseId: purchase.id,
    })),
  });
  const charged = await tx.supplierLedgerEntry.aggregate({
    where: { purchaseId: purchase.id, direction: "CHARGE" },
    _sum: { amountPaisa: true },
  });
  const total = charged._sum.amountPaisa ?? 0;
  if (purchase.supplierId && total !== 0) {
    await tx.supplierLedgerEntry.create({
      data: {
        supplierId: purchase.supplierId,
        direction: "CHARGE",
        amountPaisa: -total,
        note: `Purchase #${purchase.number} voided`,
        purchaseId: purchase.id,
      },
    });
  }
  // Paid on the spot: the money comes back into the account it left, today.
  const paidOut = await tx.moneyMovement.groupBy({
    by: ["accountId"],
    where: { purchaseId: purchase.id },
    _sum: { amountPaisa: true },
  });
  const back = paidOut.filter((m) => (m._sum.amountPaisa ?? 0) !== 0);
  if (back.length > 0) {
    await tx.moneyMovement.createMany({
      data: back.map((m) => ({
        accountId: m.accountId,
        type: "VOID_REVERSAL" as const,
        amountPaisa: -(m._sum.amountPaisa ?? 0),
        note,
        purchaseId: purchase.id,
      })),
    });
  }
  await tx.purchaseOrder.updateMany({
    where: { purchaseId: purchase.id },
    data: { status: "OPEN", closedAt: null, purchaseId: null },
  });
  await tx.purchase.update({
    where: { id: purchase.id },
    data: { status: "VOIDED", voidedAt: new Date(), voidReason: reason },
  });
}

// Undo a purchase's line items, stock-in and payable. Leaves the Purchase row.
export async function reversePurchaseEffects(
  tx: Tx,
  purchase: { id: string; supplierId: string | null }
) {
  await tx.stockMovement.deleteMany({ where: { purchaseId: purchase.id } });
  // Money it took out of Cash in Hand / Bank when paid on the spot.
  await tx.moneyMovement.deleteMany({ where: { purchaseId: purchase.id } });

  // Charges raised by this purchase. Rows created before the purchaseId column
  // existed are matched on the note they were written with.
  await tx.supplierLedgerEntry.deleteMany({
    where: {
      OR: [
        { purchaseId: purchase.id },
        ...(purchase.supplierId
          ? [
              {
                purchaseId: null,
                supplierId: purchase.supplierId,
                direction: "CHARGE" as const,
                note: `Purchase ${purchase.id.slice(-6)}`,
              },
            ]
          : []),
      ],
    },
  });

  await tx.purchaseItem.deleteMany({ where: { purchaseId: purchase.id } });
}

// A credit purchase made smaller keeps only the payments it still needs, oldest
// first; the rest goes back to being the supplier's advance (as moveBillPayments
// does for a bill). Call it with the purchase locked.
export async function trimSupplierLinks(tx: Tx, purchaseId: string, chargePaisa: number) {
  const links = await tx.supplierPaymentAllocation.findMany({
    where: { purchaseId },
    orderBy: [{ entry: { date: "asc" } }, { id: "asc" }],
    select: { id: true, amountPaisa: true },
  });
  let room = chargePaisa;
  for (const l of links) {
    if (room <= 0) await tx.supplierPaymentAllocation.delete({ where: { id: l.id } });
    else if (l.amountPaisa > room) await tx.supplierPaymentAllocation.update({ where: { id: l.id }, data: { amountPaisa: room } });
    room -= l.amountPaisa;
  }
}

// What a purchase paid on the spot takes out of the account: the goods value
// plus every landed extra (freight, duty, clearing, transport) — all of it left
// the till. A credit purchase posts only the goods value to the supplier.
export function paidOnSpotPaisa(
  totalValuePaisa: number,
  p: { freightPaisa?: number; dutyPaisa?: number; clearingPaisa?: number; transportPaisa?: number }
): number {
  return totalValuePaisa + (p.freightPaisa ?? 0) + (p.dutyPaisa ?? 0) + (p.clearingPaisa ?? 0) + (p.transportPaisa ?? 0);
}

type PurchaseForEffects = {
  id: string;
  number: number;
  supplierId: string | null;
  onCredit: boolean;
  noStock?: boolean; // bought for an outside sale: no stock-in
  date?: Date;
  paidFrom?: "CASH" | "BANK" | null;
  paidFromAccountId?: string | null; // null on older purchases: the main account
  freightPaisa?: number;
  dutyPaisa?: number;
  clearingPaisa?: number;
  transportPaisa?: number;
};

// Write the line items, stock-in, payable and cash/bank payment for a Purchase
// row that exists. `locationId`: where the goods were received (client C).
export async function applyPurchaseEffects(
  tx: Tx,
  purchase: PurchaseForEffects,
  computed: AllocatedLine[],
  totalValuePaisa: number,
  locationId: string = SHOP_LOCATION_ID
) {
  await tx.purchaseItem.createMany({
    data: computed.map((c) => ({
      purchaseId: purchase.id,
      productId: c.productId,
      qtyMilli: c.qtyMilli,
      colorId: c.colorId,
      locationId,
      supplierUnitCostPaisa: c.supplierUnitCostPaisa,
      landedUnitCostPaisa: c.landedUnitCostPaisa,
    })),
  });

  // Stock in (feature 7) at the true landed cost. One insert for every line —
  // a create per line is what pushed this transaction past its time limit.
  // Not for goods bought for an outside sale (client request 2026-12-10).
  if (!purchase.noStock) await tx.stockMovement.createMany({
    data: computed.map((c) => ({
      productId: c.productId,
      type: "PURCHASE_IN" as const,
      qtyMilli: c.qtyMilli,
      colorId: c.colorId,
      locationId,
      unitCostPaisa: c.landedUnitCostPaisa,
      reason: "Purchase received",
      purchaseId: purchase.id,
    })),
  });

  // Credit purchase posts to the supplier's payable (feature 10) — supplier price only.
  if (purchase.onCredit && purchase.supplierId) {
    await tx.supplierLedgerEntry.create({
      data: {
        supplierId: purchase.supplierId,
        direction: "CHARGE",
        amountPaisa: totalValuePaisa,
        note: `Purchase #${purchase.number}`,
        purchaseId: purchase.id,
      },
    });
  }

  // Paid on the spot (client request 2026-12-08): the money leaves Cash in Hand or the Bank.
  if (!purchase.onCredit && purchase.paidFrom) {
    const paid = paidOnSpotPaisa(totalValuePaisa, purchase);
    if (paid > 0) {
      await tx.moneyMovement.create({
        data: {
          accountId: purchase.paidFromAccountId ?? (await requireMoneyAccountId(tx, purchase.paidFrom)),
          type: "PURCHASE_PAYMENT",
          amountPaisa: -paid,
          note: `Purchase #${purchase.number}`,
          purchaseId: purchase.id,
          ...(purchase.date ? { date: purchase.date } : {}),
        },
      });
    }
  }
}

// Net stock change per product + color (thousandths) when a purchase's lines change:
// the old quantity comes back out, the new quantity goes in. A product on both sides nets out, which
// is why this is a map keyed by product and not a per-line diff. Pure, so the
// sign convention can be tested directly — it feeds `findShortProducts`, whose
// answer decides whether an edit or delete is allowed at all.
//
// Deleting a purchase is the same calculation with no new lines.
//
// Keyed per product + color + LOCATION (locStockKey): moving 50 m from Black to
// Blue nets −50 Black / +50 Blue, and re-receiving a line into the Warehouse
// instead of Shop nets −qty Shop / +qty Warehouse — never zero. Old items carry the
// location they were received into; new lines arrive at `newLocationId`. Missing
// locations mean Shop (everything before locations existed).
type DeltaItem = { productId: string; colorId: string | null; qtyMilli: number; locationId?: string };
export function stockDelta(
  oldItems: DeltaItem[],
  newLines: DeltaItem[] = [],
  newLocationId: string = SHOP_LOCATION_ID
): Map<string, number> {
  const delta = new Map<string, number>();
  for (const it of oldItems) {
    const k = locStockKey(it.productId, it.colorId, it.locationId ?? SHOP_LOCATION_ID);
    delta.set(k, (delta.get(k) ?? 0) - it.qtyMilli);
  }
  for (const l of newLines) {
    const k = locStockKey(l.productId, l.colorId, l.locationId ?? newLocationId);
    delta.set(k, (delta.get(k) ?? 0) + l.qtyMilli);
  }
  return delta;
}

/**
 * The product ids in a stockDelta map. Its keys are "product|color|location", NOT
 * product ids — passing the keys straight to recomputeLatestCosts (as edit and
 * delete used to, since colors arrived) matched no product, so a deleted
 * purchase's cost silently stayed as the product's latest cost.
 */
export function productIdsOf(delta: Map<string, number>): string[] {
  return [...new Set([...delta.keys()].map((k) => k.split("|")[0]))];
}

// Removing or shrinking a received line takes stock back out. If those pieces
// have already been sold the count would go negative, so the caller refuses and
// names the products — the owner should void the bills (or adjust stock) first.
// Checked per location: taking 50 back out of the Warehouse needs 50 in the
// Warehouse, whatever Shop holds.
export async function findShortProducts(
  tx: Tx,
  deltaByProduct: Map<string, number>
): Promise<string[]> {
  // Keys are locStockKey(productId, colorId, locationId).
  const ids = productIdsOf(deltaByProduct);
  if (ids.length === 0) return [];

  // One after the other: a transaction has a single connection.
  const grouped = await tx.stockMovement.groupBy({
    by: ["productId", "colorId", "locationId"],
    _sum: { qtyMilli: true },
    where: { productId: { in: ids } },
  });
  const products = await tx.product.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  const colors = await tx.color.findMany({ select: { id: true, name: true } });
  const locations = await tx.location.findMany({ select: { id: true, name: true } });

  const stock = new Map(grouped.map((g) => [locStockKey(g.productId, g.colorId, g.locationId), g._sum.qtyMilli ?? 0]));
  const names = new Map(products.map((p) => [p.id, p.name]));
  const colorNames = new Map(colors.map((c) => [c.id, c.name]));
  const locationNames = new Map(locations.map((l) => [l.id, l.name]));

  const short: string[] = [];
  for (const [key, delta] of deltaByProduct) {
    if ((stock.get(key) ?? 0) + delta < 0) {
      const [productId, colorId, locationId] = key.split("|");
      const name = names.get(productId) ?? productId;
      const where = locationId && locationId !== SHOP_LOCATION_ID ? ` in ${locationNames.get(locationId) ?? "another location"}` : "";
      short.push((colorId ? `${name} (${colorNames.get(colorId) ?? "color"})` : name) + where);
    }
  }
  return short;
}

// Taking this much back out would leave less than nothing: the message, or null.
export async function soldAlreadyError(tx: Tx, delta: Map<string, number>): Promise<string | null> {
  const short = await findShortProducts(tx, delta);
  if (short.length === 0) return null;
  return `Those pieces are already sold, so stock would go negative for: ${short.join(", ")}. Void the bills or adjust stock first.`;
}

// Why a purchase cannot be voided, or null when it can. Shared by the void itself
// and the AI tool's preview, so a preview never offers a void that would be refused.
export async function purchaseVoidBlocker(
  tx: Tx,
  purchase: { number: number; date: Date; noStock: boolean; items: DeltaItem[] }
): Promise<string | null> {
  const closed = await closedPeriodError(purchase.date, `Purchase #${purchase.number}`, tx);
  if (closed) return closed;
  return soldAlreadyError(tx, stockDelta(purchase.noStock ? [] : purchase.items));
}
