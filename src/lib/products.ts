import { prisma } from "@/lib/prisma";
import { SHOP_LOCATION_ID } from "@/lib/locations";
import type { Prisma } from "@/generated/prisma/client";

// Auto product code (spec feature 2): PRD-0001, PRD-0002, ... No barcode hardware;
// codes are generated and picked on screen.
//
// The highest number is found numerically in SQL. Sorting the code text instead
// breaks at PRD-10000: as text "PRD-9999" > "PRD-10000", so the next code would
// be PRD-10000 again and every new product would fail the unique index.
export async function lastProductNumber(
  db: Pick<Prisma.TransactionClient, "$queryRaw"> = prisma
): Promise<number> {
  const rows = await db.$queryRaw<{ n: number | null }[]>`
    SELECT MAX(CAST(SUBSTRING("code" FROM 5) AS BIGINT))::int AS n
    FROM "Product" WHERE "code" ~ '^PRD-[0-9]{1,9}$'`;
  return rows[0]?.n ?? 0;
}

export const formatProductCode = (n: number) => `PRD-${String(n).padStart(4, "0")}`;

export async function nextProductCode(): Promise<string> {
  return formatProductCode((await lastProductNumber()) + 1);
}

/**
 * Save a product under the next free code. Two people adding products at the same
 * moment get the same number, and the second save is refused by the database: take
 * the next number and try again. `save` must be safe to run more than once.
 */
export async function withNextProductCode<T>(save: (code: string) => Promise<T>): Promise<T> {
  for (let left = 10; ; left--) {
    const code = await nextProductCode();
    try {
      return await save(code);
    } catch (e) {
      const taken = (e as { code?: unknown } | null)?.code === "P2002";
      if (!taken || left === 0 || !(await prisma.product.count({ where: { code } }))) throw e;
    }
  }
}

// Categories are their own records (client B feedback, 2026-10-06): each one sets
// the unit its products are counted and sold in. Managed on /categories.
export async function listCategories() {
  return prisma.category.findMany({
    orderBy: { name: "asc" },
    select: { id: true, name: true, unit: { select: UNIT_FIELDS } },
  });
}

// Units picked on custom (free-text) bill/return lines, by id, in one query.
export async function unitsById(ids: string[]) {
  const rows = await prisma.unit.findMany({ where: { id: { in: ids } }, select: { id: true, ...UNIT_FIELDS } });
  return new Map(rows.map((u) => [u.id, u]));
}

// The shop's own units (piece, meter, kg, dozen…), for dropdowns.
export async function listUnits() {
  return prisma.unit.findMany({
    orderBy: { name: "asc" },
    select: { id: true, ...UNIT_FIELDS },
  });
}

// Include for any product query whose page shows quantities: the unit comes from the category.
export const UNIT_FIELDS = { name: true, short: true, decimals: true } as const;
export const PRODUCT_UNIT = { category: { select: { unit: { select: UNIT_FIELDS } } } } as const;
export const COLOR_FIELDS = { id: true, name: true, hex: true } as const;
// The brand's name, for productLabel() (src/lib/product-label.ts).
export const PRODUCT_BRAND = { brand: { select: { name: true } } } as const;
// Unit + color variants + brand: what any screen listing products needs. Flatten with colorsOf().
export const PRODUCT_INCLUDE = {
  ...PRODUCT_UNIT,
  ...PRODUCT_BRAND,
  colors: { select: { color: { select: COLOR_FIELDS } } },
} as const;

// The shop's brand list, for the product form's brand dropdown and the brand filter.
export async function listBrands() {
  return prisma.brand.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } });
}

// Stock locations (client C), Shop first then by name — for location dropdowns.
export async function listLocations() {
  const all = await prisma.location.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } });
  return [...all.filter((l) => l.id === SHOP_LOCATION_ID), ...all.filter((l) => l.id !== SHOP_LOCATION_ID)];
}

// The shop's color list, for the product form's swatch dropdown.
export async function listColors() {
  return prisma.color.findMany({ orderBy: { name: "asc" }, select: COLOR_FIELDS });
}
