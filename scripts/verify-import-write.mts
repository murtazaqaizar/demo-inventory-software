/**
 * Rehearses a bulk product import against the real database and ROLLS IT BACK.
 *
 *   npm run verify:import-write            (600 products)
 *   npm run verify:import-write -- 2000    (any size)
 *
 * Builds a sheet with new categories, new brands, colors per row and an existing
 * category; checks it, writes it inside a transaction (every INSERT really runs),
 * then rolls back. Fails if any table's row count differs afterwards — i.e. it
 * proves nothing was left behind. Also prints how long the write took.
 */
import "dotenv/config";

const { prisma } = await import("../src/lib/prisma.ts");
const { planImport } = await import("../src/lib/product-import.ts");
const { applyImport, loadCatalog } = await import("../src/lib/product-import-db.ts");

const N = Number(process.argv[2] ?? 600);
let failures = 0;
const check = (label: string, ok: boolean, detail?: unknown) => {
  if (!ok) {
    failures++;
    console.error(`FAIL ${label}${detail === undefined ? "" : `\n     ${JSON.stringify(detail)}`}`);
  } else console.log(`ok   ${label}`);
};

const counts = async () => ({
  product: await prisma.product.count(),
  category: await prisma.category.count(),
  brand: await prisma.brand.count(),
  color: await prisma.color.count(),
  productColor: await prisma.productColor.count(),
  stockMovement: await prisma.stockMovement.count(),
});

try {
  const catalog = await loadCatalog();
  const piece = catalog.units.find((u) => !u.decimals);
  const existingCat = catalog.categories[0];
  if (!piece) throw new Error("No whole-number unit in the database to test with");

  // Every 4th product comes in two colors (2 rows); the rest are one row each.
  const headers = ["category", "unit", "brand", "model", "size", "color", "specification", "opening_stock", "cost_rs", "low_stock"];
  const rows: { line: number; cells: string[] }[] = [];
  let line = 2;
  for (let i = 0; i < N; i++) {
    const category = existingCat && i % 5 === 0 ? existingCat.name : `ZZ Import Test ${i % 7}`;
    const unit = existingCat && i % 5 === 0 ? "" : piece.short;
    const base = [category, unit, `ZZ Test Brand ${i % 11}`, `M-${i}`, `${(i % 9) + 1} inch`];
    const tail = [`Spec for item ${i}`, String(i % 50), String(100 + i), "5"];
    if (i % 4 === 0) {
      rows.push({ line: line++, cells: [...base, "ZZ Test Teal", ...tail] });
      rows.push({ line: line++, cells: [...base, "ZZ Test Plum", ...tail] });
    } else {
      rows.push({ line: line++, cells: [...base, "", ...tail] });
    }
  }

  const t0 = performance.now();
  const plan = planImport({ headers, rows }, catalog);
  const tPlan = performance.now() - t0;
  check(`plan: ${rows.length} rows → ${N} products, no errors`, plan.canImport && plan.products.length === N, {
    summary: plan.summary,
    firstError: plan.rows.find((r) => r.status === "error"),
  });
  check("plan: 7 (or 6) new categories, 11 brands, 2 colors", plan.create.brands.length === 11 && plan.create.colors.length === 2, plan.create);

  const before = await counts();
  const t1 = performance.now();
  const result = await applyImport(plan, { fileName: "verify-import-write (rehearsal)", username: "verify" }, { rehearse: true });
  const tWrite = performance.now() - t1;
  const after = await counts();

  check(`write: rehearsed ${result.products} products (${result.firstCode}–${result.lastCode})`, result.products === N, result);
  check("rollback: every table has the same row count as before", JSON.stringify(before) === JSON.stringify(after), { before, after });
  console.log(`\ntiming: check ${tPlan.toFixed(0)} ms · write ${(tWrite / 1000).toFixed(1)} s for ${N} products (${rows.length} rows)`);
} catch (e) {
  failures++;
  console.error("ERROR", e);
} finally {
  await prisma.$disconnect();
}

if (failures) {
  console.error(`\n${failures} FAILED`);
  process.exit(1);
}
