/**
 * Removes the "ZZ Test …" data an import test created (see make-import-test-file.mts).
 *
 *   npm run import:test-cleanup           — shows what WOULD be deleted, deletes nothing
 *   npm run import:test-cleanup -- --yes  — deletes it
 *
 * Only touches products whose category or brand starts with "ZZ Test", and the
 * "ZZ Test" categories, brands and colors. Refuses to delete anything if a test
 * product has been put on a bill, quotation, purchase or return, or has stock
 * changes other than its import opening stock — deleting it would break those
 * documents. All deletes happen in one transaction: everything or nothing.
 */
import "dotenv/config";

const { prisma } = await import("../src/lib/prisma.ts");
const PREFIX = "ZZ Test";
const yes = process.argv.includes("--yes");

try {
  const products = await prisma.product.findMany({
    where: {
      OR: [{ category: { name: { startsWith: PREFIX } } }, { brand: { name: { startsWith: PREFIX } } }],
    },
    select: {
      id: true,
      code: true,
      _count: { select: { invoiceItems: true, quotationItems: true, purchaseItems: true, creditNoteItems: true, lastPrices: true } },
      // Anything but the import's own opening stock means someone used it.
      movements: { where: { NOT: { type: "ADJUST", reason: "Opening stock (import)" } }, select: { id: true } },
    },
  });

  const used = products.filter((p) => Object.values(p._count).some((n) => n > 0) || p.movements.length > 0);
  if (used.length) {
    console.error(
      `Refusing: ${used.length} test product(s) have been used on documents or had stock changes:\n  ` +
        used.slice(0, 20).map((p) => p.code).join(", ") +
        (used.length > 20 ? " …" : "") +
        "\nVoid/delete those documents first, or hide these products instead of deleting them."
    );
    process.exitCode = 1;
  } else {
    const ids = products.map((p) => p.id);
    // Categories/brands/colors are only removed when nothing OUTSIDE this set uses them.
    const [categories, brands, colors] = await Promise.all([
      prisma.category.findMany({
        where: { name: { startsWith: PREFIX }, products: { none: { id: { notIn: ids } } } },
        select: { id: true, name: true },
      }),
      prisma.brand.findMany({
        where: { name: { startsWith: PREFIX }, products: { none: { id: { notIn: ids } } } },
        select: { id: true, name: true },
      }),
      prisma.color.findMany({
        where: {
          name: { startsWith: PREFIX },
          variants: { none: { productId: { notIn: ids } } },
          movements: { none: { productId: { notIn: ids } } },
        },
        select: { id: true, name: true },
      }),
    ]);
    const movements = await prisma.stockMovement.count({ where: { productId: { in: ids } } });

    console.log(`${yes ? "Deleting" : "Would delete"}:`);
    console.log(`  ${products.length} products${products.length ? ` (${products[0].code} … ${products[products.length - 1].code})` : ""}`);
    console.log(`  ${movements} opening-stock entries`);
    console.log(`  ${categories.length} categories: ${categories.map((c) => c.name).join(", ") || "—"}`);
    console.log(`  ${brands.length} brands`);
    console.log(`  ${colors.length} colors: ${colors.map((c) => c.name).join(", ") || "—"}`);

    if (!yes) {
      console.log("\nNothing deleted. Run again with --yes to delete.");
    } else if (products.length + categories.length + brands.length + colors.length > 0) {
      await prisma.$transaction([
        prisma.stockMovement.deleteMany({ where: { productId: { in: ids } } }),
        prisma.productColor.deleteMany({ where: { productId: { in: ids } } }),
        prisma.product.deleteMany({ where: { id: { in: ids } } }),
        prisma.category.deleteMany({ where: { id: { in: categories.map((c) => c.id) } } }),
        prisma.brand.deleteMany({ where: { id: { in: brands.map((b) => b.id) } } }),
        prisma.color.deleteMany({ where: { id: { in: colors.map((c) => c.id) } } }),
      ]);
      console.log("\nDone.");
    }
  }
} finally {
  await prisma.$disconnect();
}
