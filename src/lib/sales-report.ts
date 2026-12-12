// Sales by brand and by party (client request 2026-12-12: "brand wise sale and
// which party"). One pair of grouped queries gives every (party, brand, unit)
// cell for the period; the page then rolls them up whichever way it is viewed.
//
// Same rules as the income statement (src/lib/reports.ts), so the two always
// agree: only ACTIVE bills (voided and record-only old bills count nowhere),
// free samples left out, returns come off in the period they happen, money
// rounded per line.

import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma/client";
import { num } from "@/lib/sql";

/** Brand filter value for products with no brand set. */
export const NO_BRAND = "none";
/** Brand filter value for free-text bill lines (not from stock). */
export const CUSTOM_ITEMS = "custom";

export const NO_BRAND_LABEL = "No brand";
export const CUSTOM_ITEMS_LABEL = "Custom items (not from stock)";

export type SalesView = "brand" | "party";

export type SalesRow = {
  key: string; // brandId / NO_BRAND / CUSTOM_ITEMS, or customerId
  name: string;
  bills: number; // bills in the period with at least one counted line
  qty: { qtyMilli: number; unit: string }[]; // per unit; units never add across
  salesPaisa: number;
  returnsPaisa: number;
  netPaisa: number; // sales − returns
  cogsPaisa: number; // net of returned goods
  profitPaisa: number;
};

type Cell = {
  customerId: string;
  customerName: string;
  brandKey: string;
  brandName: string;
  unit: string;
  qty: number | string;
  amount: number | string;
  cogs: number | string;
};

type CountRow = { key: string | null; bills: number | string };

// SQL for a line's brand key, shared by the bills and returns queries.
const brandKeySql = (alias: "it" | "ci") =>
  Prisma.sql`CASE WHEN ${Prisma.raw(alias)}."productId" IS NULL THEN ${CUSTOM_ITEMS}
                  ELSE COALESCE(p."brandId", ${NO_BRAND}) END`;

export async function getSalesReport(opts: {
  from: Date;
  to: Date;
  view: SalesView;
  brand?: string; // limit to one brand key
  customerId?: string; // limit to one party
}): Promise<{ rows: SalesRow[]; totals: SalesRow }> {
  const { from, to, view } = opts;
  const billBrand = brandKeySql("it");
  const returnBrand = brandKeySql("ci");

  const billFilters = Prisma.sql`
    ${opts.brand ? Prisma.sql`AND ${billBrand} = ${opts.brand}` : Prisma.empty}
    ${opts.customerId ? Prisma.sql`AND i."customerId" = ${opts.customerId}` : Prisma.empty}`;
  const returnFilters = Prisma.sql`
    ${opts.brand ? Prisma.sql`AND ${returnBrand} = ${opts.brand}` : Prisma.empty}
    ${opts.customerId ? Prisma.sql`AND n."customerId" = ${opts.customerId}` : Prisma.empty}`;

  const [sold, returned, counts] = await Promise.all([
    prisma.$queryRaw<Cell[]>`
      SELECT i."customerId", cu."name" AS "customerName",
             ${billBrand} AS "brandKey", COALESCE(b."name", '') AS "brandName",
             COALESCE(un."short", 'pcs') AS "unit",
             SUM(it."qtyMilli") AS "qty",
             SUM(ROUND(it."qtyMilli"::numeric * it."ratePaisa" / 1000)) AS "amount",
             SUM(ROUND(it."qtyMilli"::numeric * it."unitCostPaisa" / 1000)) AS "cogs"
      FROM "InvoiceItem" it
      JOIN "Invoice" i ON i."id" = it."invoiceId"
      JOIN "Customer" cu ON cu."id" = i."customerId"
      LEFT JOIN "Product" p ON p."id" = it."productId"
      LEFT JOIN "Brand" b ON b."id" = p."brandId"
      LEFT JOIN "Category" c ON c."id" = p."categoryId"
      LEFT JOIN "Unit" un ON un."id" = c."unitId"
      WHERE i."status" = 'ACTIVE'
        AND i."date" >= ${from} AND i."date" <= ${to}
        AND it."isSample" = false
        ${billFilters}
      GROUP BY 1, 2, 3, 4, 5
    `,
    prisma.$queryRaw<Cell[]>`
      SELECT n."customerId", cu."name" AS "customerName",
             ${returnBrand} AS "brandKey", COALESCE(b."name", '') AS "brandName",
             COALESCE(un."short", 'pcs') AS "unit",
             SUM(ci."qtyMilli") AS "qty",
             SUM(ROUND(ci."qtyMilli"::numeric * ci."ratePaisa" / 1000)) AS "amount",
             SUM(ROUND(ci."qtyMilli"::numeric * ci."unitCostPaisa" / 1000)) AS "cogs"
      FROM "CreditNoteItem" ci
      JOIN "CreditNote" n ON n."id" = ci."creditNoteId"
      JOIN "Customer" cu ON cu."id" = n."customerId"
      LEFT JOIN "Product" p ON p."id" = ci."productId"
      LEFT JOIN "Brand" b ON b."id" = p."brandId"
      LEFT JOIN "Category" c ON c."id" = p."categoryId"
      LEFT JOIN "Unit" un ON un."id" = c."unitId"
      WHERE n."date" >= ${from} AND n."date" <= ${to}
        ${returnFilters}
      GROUP BY 1, 2, 3, 4, 5
    `,
    // A bill can hold several brands, so bill counts don't add up across
    // brands: count them per row of the chosen view, and once for the total.
    prisma.$queryRaw<CountRow[]>`
      SELECT ${view === "brand" ? billBrand : Prisma.sql`i."customerId"`} AS "key",
             COUNT(DISTINCT i."id") AS "bills"
      FROM "InvoiceItem" it
      JOIN "Invoice" i ON i."id" = it."invoiceId"
      LEFT JOIN "Product" p ON p."id" = it."productId"
      WHERE i."status" = 'ACTIVE'
        AND i."date" >= ${from} AND i."date" <= ${to}
        AND it."isSample" = false
        ${billFilters}
      GROUP BY ROLLUP (1)
    `,
  ]);

  const empty = (key: string, name: string): SalesRow => ({
    key, name, bills: 0, qty: [], salesPaisa: 0, returnsPaisa: 0, netPaisa: 0, cogsPaisa: 0, profitPaisa: 0,
  });
  const brandLabel = (c: Cell) =>
    c.brandKey === CUSTOM_ITEMS ? CUSTOM_ITEMS_LABEL : c.brandKey === NO_BRAND ? NO_BRAND_LABEL : c.brandName;

  const byKey = new Map<string, SalesRow>();
  const totals = empty("total", "Total");
  const addQty = (r: SalesRow, unit: string, milli: number) => {
    const q = r.qty.find((x) => x.unit === unit);
    if (q) q.qtyMilli += milli;
    else r.qty.push({ qtyMilli: milli, unit });
  };
  const apply = (c: Cell, sign: 1 | -1) => {
    const key = view === "brand" ? c.brandKey : c.customerId;
    const name = view === "brand" ? brandLabel(c) : c.customerName;
    const row = byKey.get(key) ?? empty(key, name);
    byKey.set(key, row);
    for (const r of [row, totals]) {
      const amount = num(c.amount);
      if (sign === 1) r.salesPaisa += amount;
      else r.returnsPaisa += amount;
      r.netPaisa += sign * amount;
      r.cogsPaisa += sign * num(c.cogs);
      r.profitPaisa = r.netPaisa - r.cogsPaisa;
      // Free-text lines can mix units ("1 job + 3 m"), so their qty means little.
      if (c.brandKey !== CUSTOM_ITEMS) addQty(r, c.unit, sign * num(c.qty));
    }
  };
  for (const c of sold) apply(c, 1);
  for (const c of returned) apply(c, -1);

  for (const c of counts) {
    // ROLLUP's grand-total row has a NULL key.
    if (c.key === null) totals.bills = num(c.bills);
    else {
      const row = byKey.get(c.key);
      if (row) row.bills = num(c.bills);
    }
  }

  const rows = [...byKey.values()]
    .map((r) => ({ ...r, qty: r.qty.filter((q) => q.qtyMilli !== 0) }))
    .sort((a, b) => b.netPaisa - a.netPaisa || a.name.localeCompare(b.name));
  return { rows, totals: { ...totals, qty: totals.qty.filter((q) => q.qtyMilli !== 0) } };
}
