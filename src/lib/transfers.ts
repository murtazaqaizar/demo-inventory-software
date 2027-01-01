// Moving stock between locations (client C, 2026-11-30).
//
// A transfer is a numbered slip; each product line becomes TWO TRANSFER movements:
// −qty in the "from" location and +qty in the "to" location. Stock is the sum of
// movements, so a transfer can never change a product's total — only where it is.
// (scripts/verify-locations.mts checks exactly that.)
//
// The core lives here, not in the server action, so the test script can call it
// without a login; the action (app/(app)/transfers/actions.ts) adds the login
// check, the activity log and the page refresh.

import { prisma } from "@/lib/prisma";
import { TX_OPTIONS } from "@/lib/tx";
import { lockProducts } from "@/lib/stock-lock";
import { PRODUCT_INCLUDE } from "@/lib/products";
import { productLabel } from "@/lib/product-label";
import { formatQtyUnit, qtyError, toMilli, unitOf } from "@/lib/qty";
import { colorsOf, lineColorError, stockKey } from "@/lib/variants";

export type TransferLineInput = { productId: string; colorId?: string | null; qty: number | string };
export type TransferInput = {
  fromLocationId: string;
  toLocationId: string;
  note?: string | null;
  items: TransferLineInput[];
};
export type TransferOutcome =
  | { ok: true; id: string; number: number; lines: number; fromName: string; toName: string }
  | { ok: false; error: string };

export async function createTransfer(input: TransferInput, username: string): Promise<TransferOutcome> {
  const { fromLocationId: from, toLocationId: to } = input;
  if (!from || !to) return { ok: false, error: "Pick where the stock moves from and to." };
  if (from === to) return { ok: false, error: "Pick two different locations." };

  // Repeated lines for the same product + color are one line, so splitting a
  // quantity across rows can't get past the stock check.
  const merged = new Map<string, { productId: string; colorId: string | null; milli: number }>();
  for (const it of input.items) {
    if (!it.productId) continue;
    const milli = toMilli(it.qty);
    if (!Number.isFinite(milli) || milli <= 0) return { ok: false, error: "Enter a quantity above zero on every line." };
    const colorId = it.colorId || null;
    const k = stockKey(it.productId, colorId);
    const cur = merged.get(k);
    merged.set(k, { productId: it.productId, colorId, milli: (cur?.milli ?? 0) + milli });
  }
  if (merged.size === 0) return { ok: false, error: "Add at least one product." };
  const lines = [...merged.values()];
  const ids = [...new Set(lines.map((l) => l.productId))];

  // Product details (unit, colors, brand) are loaded BEFORE the transaction: with
  // includes, Prisma fetches the related rows in parallel, which on a transaction's
  // single connection triggers pg's "already executing a query" warning. Only the
  // stock check has to be inside — and it is.
  const products = await prisma.product.findMany({ where: { id: { in: ids }, active: true }, include: PRODUCT_INCLUDE });
  const byId = new Map(products.map((p) => [p.id, p]));
  for (const l of lines) {
    const p = byId.get(l.productId);
    if (!p) return { ok: false, error: "One of the products no longer exists. Refresh the page." };
    // Stock can be in no color on a product that has colors (a bill from before it
    // had them was voided). It may move: the stock check below finds it, or asks for a color.
    const ce = l.colorId ? lineColorError(productLabel(p), colorsOf(p).map((c) => c.id), l.colorId) : null;
    if (ce) return { ok: false, error: ce };
    const qe = qtyError(l.milli, unitOf(p));
    if (qe) return { ok: false, error: `${productLabel(p)}: ${qe}` };
  }

  return prisma.$transaction(async (tx): Promise<TransferOutcome> => {
    await lockProducts(tx, ids);
    const locs = await tx.location.findMany({ where: { id: { in: [from, to] } }, select: { id: true, name: true } });
    const fromName = locs.find((l) => l.id === from)?.name;
    const toName = locs.find((l) => l.id === to)?.name;
    if (!fromName || !toName) return { ok: false, error: "That location no longer exists. Refresh the page." };

    // Enough in the "from" location? Checked inside the transaction, just before writing.
    const have = await tx.stockMovement.groupBy({
      by: ["productId", "colorId"],
      _sum: { qtyMilli: true },
      where: { locationId: from, productId: { in: ids } },
    });
    const haveMap = new Map(have.map((h) => [stockKey(h.productId, h.colorId), h._sum.qtyMilli ?? 0]));
    for (const l of lines) {
      const p = byId.get(l.productId)!;
      const there = haveMap.get(stockKey(l.productId, l.colorId)) ?? 0;
      if (!l.colorId && there <= 0 && colorsOf(p).length) return { ok: false, error: `${productLabel(p)}: pick a color.` };
      if (there < l.milli) {
        const colorName = colorsOf(p).find((c) => c.id === l.colorId)?.name;
        return {
          ok: false,
          error: `Only ${formatQtyUnit(Math.max(there, 0), unitOf(p))} of ${productLabel(p, colorName)} in ${fromName}.`,
        };
      }
    }

    const t = await tx.stockTransfer.create({
      data: { fromLocationId: from, toLocationId: to, note: input.note?.trim() || null, username },
      select: { id: true, number: true },
    });
    // One batched insert: out of "from", into "to" — both at the product's latest
    // cost, so moving stock never changes its value either.
    await tx.stockMovement.createMany({
      data: lines.flatMap((l) => {
        const cost = byId.get(l.productId)!.latestCostPaisa;
        const base = { productId: l.productId, colorId: l.colorId, type: "TRANSFER" as const, unitCostPaisa: cost, transferId: t.id };
        return [
          { ...base, locationId: from, qtyMilli: -l.milli, reason: `Transfer #${t.number} to ${toName}` },
          { ...base, locationId: to, qtyMilli: l.milli, reason: `Transfer #${t.number} from ${fromName}` },
        ];
      }),
    });
    return { ok: true, id: t.id, number: t.number, lines: lines.length, fromName, toName };
  }, TX_OPTIONS);
}
