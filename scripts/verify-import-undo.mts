/**
 * Checks "Undo this import" end to end on the real database, then cleans up.
 *
 *   npm run verify:import-undo
 *
 * Imports 20 "ZZ Test Undo" products (new category, brand, color), then checks:
 * the import record, the "used since" block, a category shared with a hand-made
 * product surviving undo, undo itself, and undo-twice. Ends by removing its own
 * test product/category and import record, and fails if any table's row count
 * differs from the start. If it crashes midway: npm run import:test-cleanup -- --yes
 */
import "dotenv/config";

const { prisma } = await import("../src/lib/prisma.ts");
const { planImport } = await import("../src/lib/product-import.ts");
const { applyImport, loadCatalog, checkUndo, undoImport } = await import("../src/lib/product-import-db.ts");

const FILE = "verify-import-undo.xlsx";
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
  productImport: await prisma.productImport.count(),
  location: await prisma.location.count(),
});

const before = await counts();
let importId = "";
let tempLocationId = "";
try {
  // A second location, so one product can be stocked in two places (client C).
  const temp = await prisma.location.create({ data: { name: "ZZ Test Undo Location" } });
  tempLocationId = temp.id;

  // 1. Import 21 products: one new category, brand and color. The 21st (U-LOC)
  //    has the new color stocked in BOTH Shop and the test location.
  const catalog = await loadCatalog();
  const piece = catalog.units.find((u) => !u.decimals)!;
  const headers = ["category", "unit", "brand", "model", "color", "location", "opening_stock", "cost_rs"];
  const rows = Array.from({ length: 20 }, (_, i) => ({
    line: i + 2,
    cells: ["ZZ Test Undo", piece.short, "ZZ Test Undo Brand", `U-${i}`, i % 2 ? "ZZ Test Undo Color" : "", "", String(i + 1), "50"],
  }));
  rows.push(
    { line: 22, cells: ["ZZ Test Undo", piece.short, "ZZ Test Undo Brand", "U-LOC", "ZZ Test Undo Color", "", "4", "50"] },
    { line: 23, cells: ["ZZ Test Undo", piece.short, "ZZ Test Undo Brand", "U-LOC", "ZZ Test Undo Color", temp.name, "9", "50"] }
  );
  // Rows alternate color / no color, so give each its own model — fine; colors only on odd rows.
  const plan = planImport({ headers, rows }, catalog);
  check("import: plan is clean", plan.canImport, plan.rows.filter((r) => r.status === "error"));
  const result = await applyImport(plan, { fileName: FILE, username: "verify" });
  importId = result.importId;

  // 2. The record lists exactly what this import created.
  const rec = await prisma.productImport.findUniqueOrThrow({ where: { id: importId } });
  check("record: 21 products, 1 category, 1 brand, 1 color", rec.productCount === 21 && rec.categoryIds.length === 1 && rec.brandIds.length === 1 && rec.colorIds.length === 1, rec);
  check("record: products tagged with the import", (await prisma.product.count({ where: { importId } })) === 21);
  check("record: file name and user kept", rec.fileName === FILE && rec.username === "verify", rec);

  // 2b. One color in two locations: ONE color link (a second would break the
  //     unique key and fail the whole import) but stock in both places.
  const uloc = await prisma.product.findFirstOrThrow({
    where: { importId, model: "U-LOC" },
    select: { _count: { select: { colors: true } }, movements: { select: { locationId: true, qtyMilli: true }, orderBy: { qtyMilli: "asc" } } },
  });
  check("location: one color link for a color stocked in two places", uloc._count.colors === 1, uloc._count);
  check(
    "location: opening stock 4 in Shop and 9 in the test location",
    JSON.stringify(uloc.movements) === JSON.stringify([{ locationId: "loc_shop", qtyMilli: 4000 }, { locationId: temp.id, qtyMilli: 9000 }]),
    uloc.movements
  );

  // 3. A stock change since the import blocks undo — and undo deletes nothing.
  const victim = await prisma.product.findFirstOrThrow({ where: { importId }, orderBy: { code: "asc" } });
  const adj = await prisma.stockMovement.create({ data: { productId: victim.id, type: "ADJUST", qtyMilli: -1000, reason: "Manual adjustment" } });
  const blocked = await checkUndo(importId);
  check(
    "blocked: names the product and the reason",
    !blocked.ok && !!blocked.blockers?.some((b) => b.code === victim.code && b.reasons.includes("stock changed since the import")),
    blocked
  );
  const refused = await undoImport(importId, "verify");
  check("blocked: undo refuses", !refused.ok, refused);
  check("blocked: nothing was deleted", (await prisma.product.count({ where: { importId } })) === 21);
  await prisma.stockMovement.delete({ where: { id: adj.id } });

  // 4. A hand-made product in the import's new category keeps that category alive.
  const manual = await prisma.product.create({
    data: { code: "ZZTEST-MANUAL", name: "ZZ Test Undo", categoryId: rec.categoryIds[0] },
  });

  // 5. Undo.
  const ok = await checkUndo(importId);
  check("undo: allowed once the blocker is gone", ok.ok && ok.products === 21, ok);
  const done = await undoImport(importId, "verify");
  check("undo: removed 21 products, the brand and the color", done.ok && done.products === 21 && done.brands === 1 && done.colors === 1, done);
  check("undo: kept the category the hand-made product uses", done.ok && done.categories === 0, done);
  check("undo: no products left from the import", (await prisma.product.count({ where: { importId } })) === 0);
  check("undo: hand-made product untouched", !!(await prisma.product.findUnique({ where: { id: manual.id } })));
  const after = await prisma.productImport.findUniqueOrThrow({ where: { id: importId } });
  check("undo: record marked undone, by whom", !!after.undoneAt && after.undoneBy === "verify", after);

  // 6. Undo twice.
  const again = await undoImport(importId, "verify");
  check("twice: 'already been undone'", !again.ok && again.error.includes("already been undone"), again);

  // Remove the hand-made product and the category it kept alive.
  await prisma.product.delete({ where: { id: manual.id } });
  await prisma.category.deleteMany({ where: { id: rec.categoryIds[0], products: { none: {} } } });
} catch (e) {
  failures++;
  console.error("ERROR", e);
} finally {
  // The test's own import record — so it never shows in the demo's Recent imports.
  if (importId) await prisma.productImport.deleteMany({ where: { id: importId } }).catch(() => {});
  // The test location — its stock went with the undo, so nothing points at it now.
  if (tempLocationId) await prisma.location.deleteMany({ where: { id: tempLocationId } }).catch(() => {});
  const end = await counts();
  check("cleanup: every table back to its starting row count", JSON.stringify(before) === JSON.stringify(end), { before, end });
  await prisma.$disconnect();
}

if (failures) {
  console.error(`\n${failures} FAILED — leftovers can be removed with: npm run import:test-cleanup -- --yes`);
  process.exit(1);
}
