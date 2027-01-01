// The entries behind two lines of the income statement: "Free samples" and "Stock
// losses & corrections" (client request 2026-12-31: "where did it pull this amount
// from?"). Uses the same rules as getIncomeStatement, so the totals always match.

import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { closedPeriodError } from "@/lib/period";
import { num } from "@/lib/sql";
import { productDetails } from "@/lib/product-label";
import { PRODUCT_BRAND, PRODUCT_UNIT } from "@/lib/products";
import { unitOf, type Unit } from "@/lib/qty";
import { locStockKey } from "@/lib/locations";
import { lockProducts } from "@/lib/stock-lock";
import { STOCK_ENTRY_KIND, STOCK_ENTRY_VALUE, tradedBefore } from "@/lib/stock-entries";
import { TX_OPTIONS } from "@/lib/tx";

/** Entered by hand on the Products page: no bill, purchase, return or transfer behind it. */
const NO_DOCUMENT = Prisma.sql`m."invoiceId" IS NULL AND m."purchaseId" IS NULL AND m."creditNoteId" IS NULL AND m."transferId" IS NULL`;

// The three things the Products page can enter. Deleting a customer for good also
// leaves movements with no document (their old sales): those are listed, never removed.
const REMOVABLE = ["RETURN_IN", "SAMPLE_OUT", "ADJUST"];

const TYPE_LABEL: Record<string, string> = {
  RETURN_IN: "Customer return",
  SAMPLE_OUT: "Free sample",
  ADJUST: "Adjustment",
};

export type HandEntry = {
  id: string;
  kind: "sample" | "adjust";
  label: string;
  date: Date;
  code: string;
  item: string;
  location: string;
  unit: Unit | string;
  qtyMilli: number; // signed: positive = into stock
  unitCostPaisa: number;
  valuePaisa: number; // signed, at the cost it carried
  reason: string;
  enteredBy: string | null; // from the Activity log
  stockKey: string; // same product, color and place
  removable: boolean; // another entry in the list cancels it out exactly
};

export type BillSample = {
  id: string;
  invoiceId: string;
  number: number;
  date: Date;
  customer: string;
  item: string;
  unit: Unit | string;
  qtyMilli: number;
  unitCostPaisa: number;
  costPaisa: number;
};

export async function getStockEntryList(from: Date, to: Date) {
  const [raw, samples] = await Promise.all([
    prisma.$queryRaw<{ id: string; kind: "sample" | "adjust"; value: number | string; by: string | null }[]>`
      SELECT x."id", x."kind", x."value",
        (SELECT a."username" FROM "AuditLog" a
          WHERE a."action" = 'STOCK_MOVEMENT' AND a."entityId" = x."productId"
            AND a."createdAt" BETWEEN x."createdAt" - INTERVAL '2 seconds' AND x."createdAt" + INTERVAL '30 seconds'
          ORDER BY a."createdAt" LIMIT 1) AS "by"
      FROM (
        SELECT m."id", m."productId", m."createdAt", ${STOCK_ENTRY_KIND} AS "kind", ${STOCK_ENTRY_VALUE} AS "value"
        FROM "StockMovement" m
        WHERE ${NO_DOCUMENT} AND m."createdAt" >= ${from} AND m."createdAt" <= ${to}
      ) x
      WHERE x."kind" IN ('sample', 'adjust')
    `,
    prisma.invoiceItem.findMany({
      where: { isSample: true, invoice: { status: "ACTIVE", date: { gte: from, lte: to } } },
      include: {
        invoice: { select: { number: true, date: true, customer: { select: { name: true } } } },
        product: { include: { ...PRODUCT_BRAND, ...PRODUCT_UNIT } },
      },
      orderBy: [{ invoice: { date: "asc" } }, { id: "asc" }],
    }),
  ]);

  const movements = await prisma.stockMovement.findMany({
    where: { id: { in: raw.map((r) => r.id) } },
    include: {
      product: { include: { ...PRODUCT_BRAND, ...PRODUCT_UNIT } },
      color: { select: { name: true } },
      location: { select: { name: true } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const byId = new Map(raw.map((r) => [r.id, r]));

  const entries: HandEntry[] = movements.map((m) => {
    const r = byId.get(m.id)!;
    return {
      id: m.id,
      kind: r.kind,
      label: TYPE_LABEL[m.type] ?? "From a deleted customer",
      date: m.createdAt,
      code: m.product.code,
      item: [m.product.name, productDetails(m.product, m.color?.name)].filter(Boolean).join(" · "),
      location: m.location.name,
      unit: unitOf(m.product),
      qtyMilli: m.qtyMilli,
      unitCostPaisa: m.unitCostPaisa,
      valuePaisa: num(r.value),
      reason: m.reason ?? "",
      enteredBy: r.by,
      stockKey: locStockKey(m.productId, m.colorId, m.locationId),
      removable: REMOVABLE.includes(m.type),
    };
  });
  // Only an entry with its exact opposite in the list can go, and only with it.
  const hand = entries.filter((e) => e.removable);
  for (const e of hand) e.removable = hand.some((o) => o.stockKey === e.stockKey && o.qtyMilli === -e.qtyMilli);

  const billSamples: BillSample[] = samples.map((s) => ({
    id: s.id,
    invoiceId: s.invoiceId,
    number: s.invoice.number,
    date: s.invoice.date,
    customer: s.invoice.customer.name,
    item: s.product
      ? [s.product.name, productDetails(s.product)].filter(Boolean).join(" · ")
      : (s.description ?? "Custom item"),
    unit: s.product ? unitOf(s.product) : s.unit,
    qtyMilli: s.qtyMilli,
    unitCostPaisa: s.unitCostPaisa,
    costPaisa: Math.round((s.qtyMilli * s.unitCostPaisa) / 1000),
  }));

  return { entries, billSamples };
}

/**
 * Take out for good a hand-entered stock entry together with the one that undid it
 * (48 returned by mistake, 48 taken back out as a sample). Only entries that cancel
 * each other out exactly are accepted, so this can never change what is in stock.
 * The full detail goes to the Activity log in the same transaction, because after
 * this it is the only record of them. Returns what was wrong, or null.
 */
export async function removeStockEntries(
  ids: string[],
  reason: string,
  user: { id: string; username: string }
): Promise<string | null> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return "Tick the entry and the one that cancels it out.";
  return prisma.$transaction(async (tx): Promise<string | null> => {
    const products = await tx.stockMovement.findMany({ where: { id: { in: wanted } }, select: { productId: true } });
    await lockProducts(tx, products.map((p) => p.productId));

    // Read with the products held, and only what the page may remove: never opening
    // stock, and never a movement that belongs to a bill or another document.
    const allowed = await tx.$queryRaw<{ id: string }[]>`
      SELECT x."id" FROM (
        SELECT m."id", ${STOCK_ENTRY_KIND} AS "kind"
        FROM "StockMovement" m
        WHERE m."id" IN (${Prisma.join(wanted)}) AND ${NO_DOCUMENT} AND m."type"::text IN (${Prisma.join(REMOVABLE)})
      ) x
      WHERE x."kind" IN ('sample', 'adjust')
    `;
    if (allowed.length !== wanted.length) {
      return "These entries have changed, or can't be removed here. Refresh the page and try again.";
    }
    const rows = await tx.stockMovement.findMany({
      where: { id: { in: wanted } },
      include: { product: { select: { code: true, name: true } }, color: { select: { name: true } }, location: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
    });

    for (const r of rows) {
      const closed = await closedPeriodError(r.createdAt, "A stock entry", tx);
      if (closed) return closed;
    }

    const delta = new Map<string, number>();
    for (const r of rows) {
      const k = locStockKey(r.productId, r.colorId, r.locationId);
      delta.set(k, (delta.get(k) ?? 0) - r.qtyMilli);
    }
    if ([...delta.values()].some((d) => d !== 0)) {
      return "These entries don't cancel each other out, so removing them would change your stock. Tick the entry and the one that undid it.";
    }

    // A later correction counts as a loss only because the product had moved before
    // it. If these entries are that only movement, it would turn into opening stock.
    const [changed] = await tx.$queryRaw<{ code: string; milli: number; at: Date }[]>`
      SELECT p."code", m."qtyMilli" AS "milli", m."createdAt" AS "at"
      FROM "StockMovement" m
      JOIN "Product" p ON p."id" = m."productId"
      WHERE m."productId" IN (${Prisma.join([...new Set(rows.map((r) => r.productId))])})
        AND m."id" NOT IN (${Prisma.join(wanted)}) AND ${NO_DOCUMENT}
        AND m."type" = 'ADJUST' AND (m."reason" IS NULL OR m."reason" NOT ILIKE 'opening%')
        AND ${tradedBefore()} AND NOT ${tradedBefore(wanted)}
      ORDER BY m."createdAt" LIMIT 1
    `;
    if (changed) {
      return (
        `These can't be removed: the later correction of ${changed.milli > 0 ? "+" : "−"}${Math.abs(changed.milli) / 1000} on ${changed.code} ` +
        `(${changed.at.toLocaleDateString("en-PK", { dateStyle: "medium" })}) would then count as opening stock, and your profit would change. Leave them as they are.`
      );
    }

    await tx.stockMovement.deleteMany({ where: { id: { in: wanted } } });
    await tx.auditLog.createMany({
      data: rows.map((r) => ({
        userId: user.id,
        username: user.username,
        action: "STOCK_ENTRY_REMOVE",
        entity: "Product",
        entityId: r.productId,
        summary:
          `Removed stock entry of ${r.createdAt.toLocaleString("en-PK", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Karachi" })}: ` +
          `${TYPE_LABEL[r.type]} ${r.qtyMilli > 0 ? "+" : "−"}${Math.abs(r.qtyMilli) / 1000} of ${r.product.code} ${r.product.name}` +
          `${r.color ? ` (${r.color.name})` : ""} in ${r.location.name}, cost Rs ${r.unitCostPaisa / 100} each` +
          `${r.reason ? `, “${r.reason}”` : ""} — ${reason}`,
      })),
    });
    return null;
  }, TX_OPTIONS);
}
