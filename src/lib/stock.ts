import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { num } from "@/lib/sql";
import { stockKey } from "@/lib/variants";
import { locStockKey } from "@/lib/locations";
import { listLocations } from "@/lib/products";

// Current stock (in thousandths of the product unit — see src/lib/qty.ts) is the sum of all movement deltas — never a mutable
// counter, so the count can always be reconciled against its history.
export async function getStockMap(productIds?: string[]): Promise<Map<string, number>> {
  const grouped = await prisma.stockMovement.groupBy({
    by: ["productId"],
    _sum: { qtyMilli: true },
    where: productIds ? { productId: { in: productIds } } : undefined,
  });
  const map = new Map<string, number>();
  for (const g of grouped) map.set(g.productId, g._sum.qtyMilli ?? 0);
  return map;
}

// Per-color stock, keyed by stockKey(productId, colorId). Products without colors
// land under the "" color, so the key also works for them.
export async function getColorStockMap(productIds?: string[]): Promise<Map<string, number>> {
  const grouped = await prisma.stockMovement.groupBy({
    by: ["productId", "colorId"],
    _sum: { qtyMilli: true },
    where: productIds ? { productId: { in: productIds } } : undefined,
  });
  const map = new Map<string, number>();
  for (const g of grouped) map.set(stockKey(g.productId, g.colorId), g._sum.qtyMilli ?? 0);
  return map;
}

// ---------------------------------------------------------------------------
// Per location (client C, 2026-11-30). The two maps above stay the TOTALS across
// all locations, so screens that don't care where stock is keep working unchanged.
// ---------------------------------------------------------------------------

/** Stock per product + color + location, keyed by locStockKey(). */
export async function getLocationStockMap(
  productIds?: string[],
  db: Prisma.TransactionClient = prisma
): Promise<Map<string, number>> {
  const grouped = await db.stockMovement.groupBy({
    by: ["productId", "colorId", "locationId"],
    _sum: { qtyMilli: true },
    where: productIds ? { productId: { in: productIds } } : undefined,
  });
  const map = new Map<string, number>();
  for (const g of grouped) map.set(locStockKey(g.productId, g.colorId, g.locationId), g._sum.qtyMilli ?? 0);
  return map;
}

/**
 * Stock in ONE location — what a bill selling from there can actually take.
 * `byProduct`: productId → qty; `byColor`: stockKey(product, color) → qty, the same
 * keys as getColorStockMap so callers can swap one for the other. Pass the
 * transaction as `db` (after lockProducts) when the answer decides a save.
 */
export async function getStockAtLocation(
  locationId: string,
  productIds?: string[],
  db: Prisma.TransactionClient = prisma
): Promise<{ byProduct: Map<string, number>; byColor: Map<string, number> }> {
  const grouped = await db.stockMovement.groupBy({
    by: ["productId", "colorId"],
    _sum: { qtyMilli: true },
    where: { locationId, ...(productIds ? { productId: { in: productIds } } : {}) },
  });
  const byProduct = new Map<string, number>();
  const byColor = new Map<string, number>();
  for (const g of grouped) {
    const q = g._sum.qtyMilli ?? 0;
    byColor.set(stockKey(g.productId, g.colorId), q);
    byProduct.set(g.productId, (byProduct.get(g.productId) ?? 0) + q);
  }
  return { byProduct, byColor };
}

/**
 * What a bill form needs to offer "Sell from": the locations, and stock per
 * product + color + location. With a single location there is no choice to make,
 * so the per-location query is skipped.
 */
export async function locationChoice(productIds: string[]) {
  const locations = await listLocations();
  const locStock = locations.length > 1 ? Object.fromEntries(await getLocationStockMap(productIds)) : {};
  return { locations, locStock };
}

export type LowStockProduct = {
  id: string;
  name: string;
  size: string | null;
  variant: string | null;
  model: string | null;
  brand: { name: string } | null; // shaped for productDetails()
  minStockMilli: number;
  unit: string; // short label, e.g. "m"
  qty: number; // thousandths
};

// Products at or below their minimum, computed in Postgres. The dashboard used to
// load every active product plus every stock movement and filter in JS to show six.
export async function getLowStock(): Promise<LowStockProduct[]> {
  const rows = await prisma.$queryRaw<
    (Omit<LowStockProduct, "qty" | "brand"> & { brandName: string | null; qty: number | string })[]
  >`
    SELECT p."id", p."name", p."size", p."variant", p."model", p."minStockMilli",
           b."name" AS "brandName",
           COALESCE(un."short", 'pcs') AS "unit",
           COALESCE(SUM(m."qtyMilli"), 0) AS "qty"
    FROM "Product" p
    LEFT JOIN "Category" c ON c."id" = p."categoryId"
    LEFT JOIN "Unit" un ON un."id" = c."unitId"
    LEFT JOIN "Brand" b ON b."id" = p."brandId"
    LEFT JOIN "StockMovement" m ON m."productId" = p."id"
    WHERE p."active" = true
    GROUP BY p."id", p."name", p."size", p."variant", p."model", p."minStockMilli", b."name", un."short"
    HAVING COALESCE(SUM(m."qtyMilli"), 0) <= p."minStockMilli"
    ORDER BY (COALESCE(SUM(m."qtyMilli"), 0) - p."minStockMilli") ASC, p."name" ASC
  `;
  return rows.map(({ brandName, ...r }) => ({
    ...r,
    brand: brandName ? { name: brandName } : null,
    qty: num(r.qty),
  }));
}

export async function getCurrentStock(productId: string): Promise<number> {
  const res = await prisma.stockMovement.aggregate({
    _sum: { qtyMilli: true },
    where: { productId },
  });
  return res._sum.qtyMilli ?? 0;
}
