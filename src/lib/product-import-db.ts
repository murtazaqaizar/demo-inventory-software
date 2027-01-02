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
import { formatProductCode, lastProductNumber } from "@/lib/products";
import type { Catalog, ImportPlan, Ref } from "@/lib/product-import";
import { Prisma } from "@/generated/prisma/client";

// ---------------------------------------------------------------------------
// Undo an import (client C, 2026-11-30: "what if I upload the wrong file?")
// ---------------------------------------------------------------------------

/** The reason opening stock from an import carries — anything else is "used since". */
export const IMPORT_OPENING_REASON = "Opening stock (import)";

export type UndoBlocker = { code: string; reasons: string[] };
export type UndoCheck =
  | { ok: true; products: number }
  | { ok: false; error: string; blockers?: UndoBlocker[] };

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Can this import be undone? Its products must not have been used since: not on a
 * bill, quotation, purchase, purchase order or return, no saved customer price, and no stock change
 * except the import's own opening stock — deleting them would break those records.
 */
export async function checkUndo(importId: string, db: Db = prisma): Promise<UndoCheck> {
  const record = await db.productImport.findUnique({ where: { id: importId }, select: { undoneAt: true } });
  if (!record) return { ok: false, error: "That import no longer exists." };
  if (record.undoneAt) return { ok: false, error: "That import has already been undone." };

  const products = await db.product.findMany({
    where: { importId },
    orderBy: { code: "asc" },
    select: {
      code: true,
      _count: { select: { invoiceItems: true, quotationItems: true, purchaseItems: true, creditNoteItems: true, poItems: true, lastPrices: true } },
      movements: { where: { NOT: { type: "ADJUST", reason: IMPORT_OPENING_REASON } }, select: { id: true }, take: 1 },
    },
  });
  const blockers: UndoBlocker[] = [];
  for (const p of products) {
    const c = p._count;
    const reasons = [
      c.invoiceItems && "on a bill",
      c.quotationItems && "on a quotation",
      c.purchaseItems && "on a purchase",
      c.poItems && "on a purchase order",
      c.creditNoteItems && "on a return",
      c.lastPrices && "has a saved customer price",
      p.movements.length && "stock changed since the import",
    ].filter((r): r is string => typeof r === "string");
    if (reasons.length) blockers.push({ code: p.code, reasons });
  }
  if (blockers.length) {
    return {
      ok: false,
      error: `${blockers.length} of these products ${blockers.length === 1 ? "has" : "have"} been used since the import, so it can't be undone.`,
      blockers,
    };
  }
  return { ok: true, products: products.length };
}

export type UndoResult = { products: number; categories: number; brands: number; colors: number; fileName: string };

/**
 * Remove what an import added, all or nothing: its products (with their opening
 * stock and color links), then the categories, brands and colors it created —
 * each only if nothing else uses it now. The check runs again INSIDE the
 * transaction, so a bill made after the owner looked at the page still blocks it;
 * and the database's own foreign keys refuse to delete anything a document points at.
 */
export async function undoImport(
  importId: string,
  username: string
): Promise<Extract<UndoCheck, { ok: false }> | ({ ok: true } & UndoResult)> {
  return prisma.$transaction(async (tx) => {
    const check = await checkUndo(importId, tx);
    if (!check.ok) return check;
    const record = await tx.productImport.findUniqueOrThrow({ where: { id: importId } });
    const ids = (await tx.product.findMany({ where: { importId }, select: { id: true } })).map((p) => p.id);

    await tx.stockMovement.deleteMany({ where: { productId: { in: ids } } });
    await tx.productColor.deleteMany({ where: { productId: { in: ids } } });
    await tx.product.deleteMany({ where: { id: { in: ids } } });
    // What the import created, if nothing else uses it now.
    const categories = await tx.category.deleteMany({ where: { id: { in: record.categoryIds }, products: { none: {} } } });
    const brands = await tx.brand.deleteMany({ where: { id: { in: record.brandIds }, products: { none: {} } } });
    const colors = await tx.color.deleteMany({
      where: {
        id: { in: record.colorIds },
        variants: { none: {} },
        movements: { none: {} },
        purchaseItems: { none: {} },
        invoiceItems: { none: {} },
        creditNoteItems: { none: {} },
        quotationItems: { none: {} },
        poItems: { none: {} },
      },
    });
    await tx.productImport.update({ where: { id: importId }, data: { undoneAt: new Date(), undoneBy: username } });

    return {
      ok: true as const,
      products: ids.length,
      categories: categories.count,
      brands: brands.count,
      colors: colors.count,
      fileName: record.fileName,
    };
  }, { ...TX_OPTIONS, timeout: 60_000 });
}

/** The latest imports for the "Recent imports" list, with how many products remain. */
export async function recentImports(take = 10) {
  return prisma.productImport.findMany({
    orderBy: { createdAt: "desc" },
    take,
    select: {
      id: true,
      fileName: true,
      username: true,
      productCount: true,
      createdAt: true,
      undoneAt: true,
      undoneBy: true,
      _count: { select: { products: true } },
    },
  });
}

/** Everything planImport compares the sheet against, in six parallel queries. */
export async function loadCatalog(db: Prisma.TransactionClient | typeof prisma = prisma): Promise<Catalog> {
  const [units, categories, brands, colors, locations, products] = await Promise.all([
    db.unit.findMany({ select: { id: true, name: true, short: true, decimals: true } }),
    db.category.findMany({ select: { id: true, name: true, unitId: true } }),
    db.brand.findMany({ select: { id: true, name: true } }),
    db.color.findMany({ select: { id: true, name: true } }),
    db.location.findMany({ select: { id: true, name: true } }),
    db.product.findMany({
      where: { active: true },
      select: { code: true, categoryId: true, brandId: true, model: true, size: true, variant: true },
    }),
  ]);
  return { units, categories, brands, colors, locations, products };
}

// Products per INSERT. ~12 columns × 500 = 6,000 parameters — far under the limit.
const CHUNK = 500;
function chunks<T>(xs: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += CHUNK) out.push(xs.slice(i, i + CHUNK));
  return out;
}

export type ImportResult = {
  importId: string; // the ProductImport record — what Undo works from
  products: number;
  categories: number;
  brands: number;
  colors: number;
  firstCode: string;
  lastCode: string;
};

/** Who imported which file — stored on the ProductImport record. */
export type ImportMeta = { fileName: string; username: string };

/** What is left to import changed between the check and the save. Nothing was written. */
export class ImportChanged extends Error {
  constructor(public plan: ImportPlan) {
    super("the shop changed since the import was checked");
  }
}

// Any fixed number: imports take turns on it.
const IMPORT_LOCK = 20270102;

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
 *
 * `replan`: makes the plan again from the shop as it is once nobody else can add
 * products. Always pass it when saving: the same file sent twice at once would
 * otherwise add every product twice. Throws ImportChanged when nothing is left.
 */
export async function applyImport(
  plan: ImportPlan,
  meta: ImportMeta,
  { rehearse = false, replan }: { rehearse?: boolean; replan?: (catalog: Catalog) => ImportPlan } = {}
): Promise<ImportResult> {
  if (!plan.canImport) throw new Error("applyImport called with a plan that can't be imported");
  try {
    return await writePlan(plan, meta, rehearse, replan);
  } catch (e) {
    if (e instanceof Rehearsal) return e.result;
    throw e;
  }
}

function writePlan(checked: ImportPlan, meta: ImportMeta, rehearse: boolean, replan?: (catalog: Catalog) => ImportPlan): Promise<ImportResult> {
  return prisma.$transaction(
    async (tx) => {
      let plan = checked;
      if (replan) {
        // Other imports wait, and so does the New product form for these categories.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${IMPORT_LOCK})`;
        const ids = plan.products.flatMap((p) => ("id" in p.category ? [p.category.id] : []));
        if (ids.length) await tx.$queryRaw`SELECT "id" FROM "Category" WHERE "id" IN (${Prisma.join([...new Set(ids)])}) ORDER BY "id" FOR NO KEY UPDATE`;
        plan = replan(await loadCatalog(tx));
        if (!plan.canImport) throw new ImportChanged(plan);
      }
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
      // The import record, so Undo knows exactly what this import added. Created in
      // the same transaction: if the import fails, the record never existed either.
      const record = await tx.productImport.create({
        data: {
          fileName: meta.fileName.slice(0, 200),
          username: meta.username,
          productCount: plan.products.length,
          categoryIds: newCats.map((c) => c.id),
          brandIds: newBrands.map((b) => b.id),
          colorIds: newColors.map((c) => c.id),
        },
        select: { id: true },
      });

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
      let n = await lastProductNumber(tx);
      const rows = plan.products.map((p) => {
        const categoryId = idOf(p.category, "category");
        return {
          plan: p,
          data: {
            code: formatProductCode(++n),
            name: catName.get(categoryId)!,
            categoryId,
            brandId: p.brand ? idOf(p.brand, "brand") : null,
            model: p.model,
            size: p.size,
            variant: p.variant,
            specification: p.specification,
            minStockMilli: p.minStockMilli,
            latestCostPaisa: p.costPaisa,
            importId: record.id,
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
      //    batched: one ProductColor per product + color, one ADJUST movement per
      //    non-zero stock entry, in that entry's location.
      //    A color stocked in two locations is two stock entries but ONE variant:
      //    writing it twice would break ProductColor's unique key and fail the import.
      const variants = new Map<string, { productId: string; colorId: string }>();
      const movements: Prisma.StockMovementCreateManyInput[] = [];
      for (const r of rows) {
        const productId = idByCode.get(r.data.code)!;
        for (const s of r.plan.stock) {
          const colorId = s.color ? idOf(s.color, "color") : null;
          if (colorId) variants.set(`${productId}|${colorId}`, { productId, colorId });
          if (s.openingMilli > 0) {
            movements.push({
              productId,
              type: "ADJUST",
              qtyMilli: s.openingMilli,
              colorId,
              locationId: s.locationId,
              unitCostPaisa: r.data.latestCostPaisa,
              reason: IMPORT_OPENING_REASON, // how undo tells this apart from later stock changes
            });
          }
        }
      }
      for (const part of chunks([...variants.values()])) await tx.productColor.createMany({ data: part });
      for (const part of chunks(movements)) await tx.stockMovement.createMany({ data: part });

      const result = {
        importId: record.id,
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
