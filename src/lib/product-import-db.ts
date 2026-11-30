// Bulk product import — the DATABASE side (client C, 2026-11-30).
//
// The rules live in product-import.ts (pure, tested by `npm run verify:import`).
// This file only (1) loads the snapshot those rules compare against and (2) writes
// a plan that passed them.
//
// Writing follows the lesson in src/lib/tx.ts: never one statement per row inside
// a transaction — every row is a network round-trip to Supabase, and 600 of them
// blow the transaction's time limit. Each table gets ONE batched INSERT (split into
// chunks only to stay under Postgres' 65,535-parameter limit), so the whole import
// is about a dozen statements however many products the sheet has.

import { prisma } from "@/lib/prisma";
import { TX_OPTIONS } from "@/lib/tx";
import type { Catalog, ImportPlan, Ref } from "@/lib/product-import";
import type { Prisma } from "@/generated/prisma/client";

/** Everything planImport compares the sheet against, in five parallel queries. */
export async function loadCatalog(db: Prisma.TransactionClient | typeof prisma = prisma): Promise<Catalog> {
  const [units, categories, brands, colors, products] = await Promise.all([
    db.unit.findMany({ select: { id: true, name: true, short: true, decimals: true } }),
    db.category.findMany({ select: { id: true, name: true, unitId: true } }),
    db.brand.findMany({ select: { id: true, name: true } }),
    db.color.findMany({ select: { id: true, name: true } }),
    db.product.findMany({
      where: { active: true },
      select: { code: true, categoryId: true, brandId: true, model: true, size: true, variant: true },
    }),
  ]);
  return { units, categories, brands, colors, products };
}

// Products per INSERT. ~12 columns × 500 = 6,000 parameters — far under the limit.
const CHUNK = 500;
function chunks<T>(xs: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += CHUNK) out.push(xs.slice(i, i + CHUNK));
  return out;
}

export type ImportResult = { products: number; categories: number; brands: number; colors: number; firstCode: string; lastCode: string };

// Thrown on purpose at the end of a rehearsal so Prisma rolls the transaction back.
class Rehearsal extends Error {
  constructor(public result: ImportResult) {
    super("rehearsal — rolled back");
  }
}

/**
 * Write a plan that passed planImport, all or nothing. Call it with a plan made
 * moments ago from a fresh catalog. If something changed in between (someone
 * added the same brand or product code), a unique constraint fails, the whole
 * transaction rolls back, and safeAction reports it — nothing half-imported.
 *
 * `rehearse: true` runs every INSERT for real, then rolls back: the database ends
 * exactly as it started. Used by scripts/verify-import-write.mts to test the SQL
 * and time it on a live database without leaving test products behind.
 */
export async function applyImport(plan: ImportPlan, { rehearse = false } = {}): Promise<ImportResult> {
  if (!plan.canImport) throw new Error("applyImport called with a plan that can't be imported");
  try {
    return await writePlan(plan, rehearse);
  } catch (e) {
    if (e instanceof Rehearsal) return e.result;
    throw e;
  }
}

function writePlan(plan: ImportPlan, rehearse: boolean): Promise<ImportResult> {
  return prisma.$transaction(
    async (tx) => {
      const low = (s: string) => s.toLowerCase();

      // 1. New categories, brands, colors — one INSERT each, ids back by name.
      const newCats = plan.create.categories.length
        ? await tx.category.createManyAndReturn({ data: plan.create.categories, select: { id: true, name: true } })
        : [];
      const newBrands = plan.create.brands.length
        ? await tx.brand.createManyAndReturn({ data: plan.create.brands.map((name) => ({ name })), select: { id: true, name: true } })
        : [];
      const newColors = plan.create.colors.length
        ? await tx.color.createManyAndReturn({ data: plan.create.colors, select: { id: true, name: true } })
        : [];
      const created = {
        category: new Map(newCats.map((c) => [low(c.name), c.id])),
        brand: new Map(newBrands.map((b) => [low(b.name), b.id])),
        color: new Map(newColors.map((c) => [low(c.name), c.id])),
      };
      const idOf = (ref: Ref, kind: keyof typeof created): string => {
        if ("id" in ref) return ref.id;
        const id = created[kind].get(low(ref.create));
        if (!id) throw new Error(`Import: ${kind} "${ref.create}" was not created`);
        return id;
      };

      // Category names: a product's `name` is its category's name (products have
      // no name of their own — see products/actions.ts).
      const catIds = [...new Set(plan.products.map((p) => idOf(p.category, "category")))];
      const catName = new Map(
        (await tx.category.findMany({ where: { id: { in: catIds } }, select: { id: true, name: true } })).map((c) => [c.id, c.name])
      );

      // 2. Product codes: read the last PRD-number once, then count up. (Same scheme
      //    as nextProductCode; a code taken meanwhile fails the unique index and
      //    rolls everything back rather than skipping a number silently.)
      const last = await tx.product.findFirst({
        where: { code: { startsWith: "PRD-" } },
        orderBy: { code: "desc" },
        select: { code: true },
      });
      let n = last ? parseInt(last.code.replace("PRD-", ""), 10) || 0 : 0;
      const rows = plan.products.map((p) => {
        const categoryId = idOf(p.category, "category");
        return {
          plan: p,
          data: {
            code: `PRD-${String(++n).padStart(4, "0")}`,
            name: catName.get(categoryId)!,
            categoryId,
            brandId: p.brand ? idOf(p.brand, "brand") : null,
            model: p.model,
            size: p.size,
            variant: p.variant,
            specification: p.specification,
            minStockMilli: p.minStockMilli,
            latestCostPaisa: p.costPaisa,
          },
        };
      });

      // 3. Products, in chunks; ids come back so colors and stock can point at them.
      const idByCode = new Map<string, string>();
      for (const part of chunks(rows)) {
        const made = await tx.product.createManyAndReturn({ data: part.map((r) => r.data), select: { id: true, code: true } });
        for (const m of made) idByCode.set(m.code, m.id);
      }

      // 4. Color variants and opening stock — same as the product form does, but
      //    batched: one ProductColor per color, one ADJUST movement per non-zero stock.
      const variants: { productId: string; colorId: string }[] = [];
      const movements: Prisma.StockMovementCreateManyInput[] = [];
      for (const r of rows) {
        const productId = idByCode.get(r.data.code)!;
        for (const s of r.plan.stock) {
          const colorId = s.color ? idOf(s.color, "color") : null;
          if (colorId) variants.push({ productId, colorId });
          if (s.openingMilli > 0) {
            movements.push({
              productId,
              type: "ADJUST",
              qtyMilli: s.openingMilli,
              colorId,
              unitCostPaisa: r.data.latestCostPaisa,
              reason: "Opening stock (import)",
            });
          }
        }
      }
      for (const part of chunks(variants)) await tx.productColor.createMany({ data: part });
      for (const part of chunks(movements)) await tx.stockMovement.createMany({ data: part });

      const result = {
        products: rows.length,
        categories: newCats.length,
        brands: newBrands.length,
        colors: newColors.length,
        firstCode: rows[0]?.data.code ?? "",
        lastCode: rows[rows.length - 1]?.data.code ?? "",
      };
      if (rehearse) {
        // Prove the rows really went in, then undo everything.
        const back = await tx.product.count({ where: { code: { in: rows.map((r) => r.data.code) } } });
        if (back !== rows.length) throw new Error(`Rehearsal: wrote ${rows.length} products, found ${back}`);
        throw new Rehearsal(result);
      }
      return result;
    },
    // A 5,000-row sheet is still only ~25 statements; the longer timeout is margin
    // for a slow connection, not room for per-row loops.
    { ...TX_OPTIONS, timeout: 60_000 }
  );
}
