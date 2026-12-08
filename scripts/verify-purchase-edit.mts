/**
 * Verification for supplier and purchase add/edit/delete.
 *
 *   npm run verify:purchases
 *
 * Exercises the REAL shipped functions from src/lib/purchasing.ts and
 * src/lib/suppliers.ts (the same ones the server actions call) against the real
 * database, inside ONE interactive transaction that is always rolled back.
 * Nothing is left behind.
 *
 * What it proves:
 *   - creating a purchase writes stock, landed cost and the supplier payable
 *   - editing reverses the old effects exactly and re-applies the new ones
 *     (no double-counted stock, no stale payable)
 *   - a product dropped from the purchase keeps its cost (nothing to fall back to)
 *   - the stock-delta map nets the right sign per product
 *   - the negative-stock guard fires when the goods have already been sold
 *   - deleting reverses everything and removes the purchase
 *   - a supplier counts as "has history" exactly when it has purchases or
 *     ledger entries — the delete-or-hide decision
 *
 * NOT covered here: the server actions' own auth checks and zod validation, and
 * the UI itself. Actions live in "use server" files a script cannot import.
 */
import "dotenv/config";
import { PrismaClient, type Prisma } from "../src/generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const isLocal = ["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname);
process.env.DATABASE_URL = url;

const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: url,
    ...(isLocal ? {} : { ssl: { rejectUnauthorized: false } }),
  }),
  log: [{ emit: "event", level: "query" }],
});

// Counting statements is how the transaction-timeout regression gets caught:
// the work per purchase must not grow with the number of lines.
let queryCount = 0;
prisma.$on("query", () => {
  queryCount++;
});

const {
  allocateLandedCost,
  applyPurchaseEffects,
  findShortProducts,
  applyAverageCost,
  costLines,
  reversePurchaseEffects,
  stockDelta,
  voidPurchaseEffects,
} = await import("../src/lib/purchasing.js");
const { supplierHasHistory, getSupplierBalance } = await import("../src/lib/suppliers.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    console.log(`  PASS  ${label} = ${a}`);
  } else {
    failures++;
    console.error(`  FAIL  ${label}\n        expected ${e}\n        got      ${a}`);
  }
}

const TAG = `verify-${Date.now()}`;
class Rollback extends Error {}

type Tx = Prisma.TransactionClient;

async function stockOf(tx: Tx, productId: string) {
  const r = await tx.stockMovement.aggregate({
    _sum: { qtyMilli: true },
    where: { productId },
  });
  return (r._sum.qtyMilli ?? 0) / 1000; // in units
}
async function payableOf(tx: Tx, supplierId: string) {
  const rows = await tx.supplierLedgerEntry.findMany({ where: { supplierId } });
  return rows.reduce((s, r) => s + (r.direction === "CHARGE" ? r.amountPaisa : -r.amountPaisa), 0);
}

try {
  await prisma.$transaction(
    async (tx) => {
      // --- fixture ---------------------------------------------------------
      const supplier = await tx.supplier.create({ data: { name: `${TAG} supplier` } });
      const a = await tx.product.create({
        data: { code: `${TAG}-A`, name: `${TAG} product A`, latestCostPaisa: 0 },
      });
      const b = await tx.product.create({
        data: { code: `${TAG}-B`, name: `${TAG} product B`, latestCostPaisa: 0 },
      });

      // --- 1. create: 100 @ Rs100 + 50 @ Rs200, Rs1000 freight, on credit ---
      console.log("\n1. Create purchase (import, on credit)");
      const p1 = allocateLandedCost(
        [
          { productId: a.id, qtyMilli: 100000, colorId: null, supplierUnitCostPaisa: 10_000 },
          { productId: b.id, qtyMilli: 50000, colorId: null, supplierUnitCostPaisa: 20_000 },
        ],
        100_000 // Rs1,000 freight
      );
      const purchase = await tx.purchase.create({
        data: { supplierId: supplier.id, isImport: true, onCredit: true, freightPaisa: 100_000 },
      });
      await applyAverageCost(tx, [], costLines(p1.lines));
      await applyPurchaseEffects(tx, purchase, p1.lines, p1.totalValuePaisa);

      check("goods value (paisa)", p1.totalValuePaisa, 2_000_000);
      // Readable identity: a number of its own, and the payable it raises is
      // labelled with that number rather than a slice of the cuid.
      check("purchase got a number", Number.isInteger(purchase.number) && purchase.number > 0, true);
      check(
        "payable is labelled with the number",
        (await tx.supplierLedgerEntry.findFirstOrThrow({ where: { purchaseId: purchase.id } })).note,
        `Purchase #${purchase.number}`
      );
      check("stock A", await stockOf(tx, a.id), 100);
      check("stock B", await stockOf(tx, b.id), 50);
      check("payable (paisa)", await payableOf(tx, supplier.id), 2_000_000);
      // Freight Rs1000 split by value: Rs500 to each line → +Rs5/pc on A, +Rs20/pc on B.
      check(
        "latest cost A (landed)",
        (await tx.product.findUniqueOrThrow({ where: { id: a.id } })).latestCostPaisa,
        10_500
      );
      check(
        "latest cost B (landed)",
        (await tx.product.findUniqueOrThrow({ where: { id: b.id } })).latestCostPaisa,
        21_000
      );

      // The detail page reads one supplier's payable through getSupplierBalance;
      // it must agree with the ledger sum the suppliers list shows.
      check(
        "single-supplier balance matches the ledger",
        await getSupplierBalance(supplier.id, tx),
        await payableOf(tx, supplier.id)
      );

      // Delete-or-hide decision: this supplier now has a purchase AND a charge.
      const fresh = await tx.supplier.create({ data: { name: `${TAG} unused supplier` } });
      check("supplier with a purchase has history (→ hide)", await supplierHasHistory(tx, supplier.id), true);
      check("never-used supplier has no history (→ delete)", await supplierHasHistory(tx, fresh.id), false);

      // --- 2. edit: A down to 60 pcs, B removed, no extras, no longer credit -
      console.log("\n2. Edit purchase (A 100→60, drop B, cash instead of credit)");
      const p2 = allocateLandedCost(
        [{ productId: a.id, qtyMilli: 60000, colorId: null, supplierUnitCostPaisa: 10_000 }],
        0
      );
      await applyAverageCost(tx, costLines(p1.lines), costLines(p2.lines));
      await reversePurchaseEffects(tx, purchase);
      const edited = await tx.purchase.update({
        where: { id: purchase.id },
        data: { isImport: false, onCredit: false, freightPaisa: 0 },
      });
      await applyPurchaseEffects(tx, edited, p2.lines, p2.totalValuePaisa);

      check("stock A after edit", await stockOf(tx, a.id), 60);
      check("stock B after edit (line removed)", await stockOf(tx, b.id), 0);
      check("payable after edit (no longer credit)", await payableOf(tx, supplier.id), 0);
      check("line items after edit", await tx.purchaseItem.count({ where: { purchaseId: purchase.id } }), 1);
      check(
        "latest cost A after edit (no extras)",
        (await tx.product.findUniqueOrThrow({ where: { id: a.id } })).latestCostPaisa,
        10_000
      );
      // B has no PURCHASE_IN left, so its cost is deliberately left as it was.
      check(
        "latest cost B unchanged (nothing to fall back to)",
        (await tx.product.findUniqueOrThrow({ where: { id: b.id } })).latestCostPaisa,
        21_000
      );

      // --- 3. stock-delta signs --------------------------------------------
      // This map is what the guard actually judges, so its signs matter more
      // than anything else here. A product on both sides must net, not stack.
      console.log("\n3. Stock-delta map");
      check(
        "delete: the whole quantity comes back out",
        [...stockDelta([{ productId: a.id, colorId: null, qtyMilli: 60000 }])],
        [[`${a.id}||loc_shop`, -60_000]]
      );
      check(
        "edit: A 100→60 nets −40, dropped B nets −50",
        [...stockDelta(
          [
            { productId: a.id, colorId: null, qtyMilli: 100000 },
            { productId: b.id, colorId: null, qtyMilli: 50000 },
          ],
          [{ productId: a.id, colorId: null, qtyMilli: 60000 }]
        )],
        [
          [`${a.id}||loc_shop`, -40_000],
          [`${b.id}||loc_shop`, -50_000],
        ]
      );
      check(
        "edit: increasing a line nets positive (never blocks)",
        [...stockDelta([{ productId: a.id, colorId: null, qtyMilli: 60000 }], [{ productId: a.id, colorId: null, qtyMilli: 100000 }])],
        [[`${a.id}||loc_shop`, 40_000]]
      );

      // --- 4. negative-stock guard -----------------------------------------
      console.log("\n4. Negative-stock guard once the goods are sold");
      const sale = await tx.stockMovement.create({
        data: { productId: a.id, type: "SALE_OUT", qtyMilli: -50_000, unitCostPaisa: 10_000 },
      });
      check("stock A after selling 50", await stockOf(tx, a.id), 10);
      const deleteDelta = stockDelta([{ productId: a.id, colorId: null, qtyMilli: 60000 }]);
      check("delete blocked, names the product", await findShortProducts(tx, deleteDelta), [
        `${TAG} product A`,
      ]);
      await tx.stockMovement.delete({ where: { id: sale.id } }); // un-sell for step 5
      check("guard allows delete once nothing is sold", await findShortProducts(tx, deleteDelta), []);

      // --- 4c. color variants ---------------------------------------------
      console.log("\n4c. Stock per color (one pipe, three colors)");
      const pipe = await tx.product.create({
        data: {
          code: `${TAG}-P`,
          name: `${TAG} pipe`,
          colors: { create: [{ colorId: "color_black" }, { colorId: "color_blue" }, { colorId: "color_white" }] },
        },
      });
      const pp = allocateLandedCost(
        [
          { productId: pipe.id, qtyMilli: 300_000, colorId: "color_black", supplierUnitCostPaisa: 5_000 },
          { productId: pipe.id, qtyMilli: 200_000, colorId: "color_white", supplierUnitCostPaisa: 5_000 },
          { productId: pipe.id, qtyMilli: 150_000, colorId: "color_blue", supplierUnitCostPaisa: 5_000 },
        ],
        0
      );
      const pipePurchase = await tx.purchase.create({ data: { supplierId: supplier.id } });
      await applyPurchaseEffects(tx, pipePurchase, pp.lines, pp.totalValuePaisa);
      const byColor = async () =>
        Object.fromEntries(
          (
            await tx.stockMovement.groupBy({ by: ["colorId"], _sum: { qtyMilli: true }, where: { productId: pipe.id } })
          )
            .map((g) => [g.colorId, (g._sum.qtyMilli ?? 0) / 1000] as const)
            .sort((x, y) => String(x[0]).localeCompare(String(y[0])))
        );
      check("each color holds its own stock", await byColor(), { color_black: 300, color_blue: 150, color_white: 200 });
      check("pipe total = 650", await stockOf(tx, pipe.id), 650);
      // Moving 50 from Black to Blue on an edit nets per color, not to zero.
      check(
        "edit Black 300→250, Blue 150→200 nets −50 / +50",
        [...stockDelta(
          [
            { productId: pipe.id, colorId: "color_black", qtyMilli: 300_000 },
            { productId: pipe.id, colorId: "color_blue", qtyMilli: 150_000 },
          ],
          [
            { productId: pipe.id, colorId: "color_black", qtyMilli: 250_000 },
            { productId: pipe.id, colorId: "color_blue", qtyMilli: 200_000 },
          ]
        )],
        [[`${pipe.id}|color_black|loc_shop`, -50_000], [`${pipe.id}|color_blue|loc_shop`, 50_000]]
      );
      // Sell 140 Blue: deleting the purchase must be blocked for Blue only (10 left < 150).
      await tx.stockMovement.create({
        data: { productId: pipe.id, colorId: "color_blue", type: "SALE_OUT", qtyMilli: -140_000 },
      });
      check(
        "guard names the short color",
        await findShortProducts(tx, stockDelta(pp.lines)),
        [`${TAG} pipe (Blue)`]
      );
      await tx.stockMovement.deleteMany({ where: { productId: pipe.id } });
      await tx.purchaseItem.deleteMany({ where: { purchaseId: pipePurchase.id } });
      await tx.purchase.delete({ where: { id: pipePurchase.id } });

      // --- 4b. decimal meters ----------------------------------------------
      console.log("\n4b. Decimal quantity in meters");
      const wire = await tx.category.create({ data: { name: `${TAG} wire`, unitId: "unit_meter" } });
      const c = await tx.product.create({
        data: { code: `${TAG}-C`, name: `${TAG} product C`, categoryId: wire.id },
      });
      // 250.5 m @ Rs12.34/m = Rs3,091.17 (250.5 × 1,234 = 309,117 paisa exactly)
      const p3 = allocateLandedCost([{ productId: c.id, qtyMilli: 250_500, colorId: null, supplierUnitCostPaisa: 1_234 }], 25_050);
      const meterPurchase = await tx.purchase.create({ data: { supplierId: supplier.id, freightPaisa: 25_050 } });
      await applyAverageCost(tx, [], costLines(p3.lines));
      await applyPurchaseEffects(tx, meterPurchase, p3.lines, p3.totalValuePaisa);
      check("stock C = 250.5 m", await stockOf(tx, c.id), 250.5);
      check("goods value 250.5 x Rs12.34", p3.totalValuePaisa, 309_117);
      // Rs250.50 freight over 250.5 m = +Rs1.00/m
      check("landed cost per meter", (await tx.product.findUniqueOrThrow({ where: { id: c.id } })).latestCostPaisa, 1_334);
      await reversePurchaseEffects(tx, meterPurchase);
      await tx.purchase.delete({ where: { id: meterPurchase.id } });

      // --- 5. void (accounting P1: nothing is deleted) ----------------------
      console.log("\n5. Void purchase");
      const editedItems = await tx.purchaseItem.findMany({ where: { purchaseId: purchase.id } });
      await applyAverageCost(tx, costLines(editedItems), []);
      await voidPurchaseEffects(tx, { ...edited, items: editedItems }, "verify");

      check("stock A after void", await stockOf(tx, a.id), 0);
      check("payable after void", await payableOf(tx, supplier.id), 0);
      check("purchase row kept, marked VOIDED", (await tx.purchase.findUniqueOrThrow({ where: { id: purchase.id } })).status, "VOIDED");
      check("line items kept", await tx.purchaseItem.count({ where: { purchaseId: purchase.id } }), 1);
      check("stock rows kept: the receipt and its reversal", await tx.stockMovement.count({ where: { purchaseId: purchase.id } }), 2);
      check("avg cost A unchanged when the last units leave", (await tx.product.findUniqueOrThrow({ where: { id: a.id } })).latestCostPaisa, 10_000);
      // A voided purchase is history, so the supplier is hidden rather than deleted.
      check("supplier still has history after a void", await supplierHasHistory(tx, supplier.id), true);

      // --- 5b. weighted average across two purchases ------------------------
      console.log("\n5b. Weighted average cost");
      const w = await tx.product.create({ data: { code: `${TAG}-W`, name: `${TAG} avg product`, latestCostPaisa: 0 } });
      const w1 = allocateLandedCost([{ productId: w.id, qtyMilli: 10_000, colorId: null, supplierUnitCostPaisa: 10_000 }], 0);
      const wp1 = await tx.purchase.create({ data: { supplierId: supplier.id } });
      await applyAverageCost(tx, [], costLines(w1.lines));
      await applyPurchaseEffects(tx, wp1, w1.lines, w1.totalValuePaisa);
      const w2 = allocateLandedCost([{ productId: w.id, qtyMilli: 30_000, colorId: null, supplierUnitCostPaisa: 20_000 }], 0);
      const wp2 = await tx.purchase.create({ data: { supplierId: supplier.id } });
      await applyAverageCost(tx, [], costLines(w2.lines));
      await applyPurchaseEffects(tx, wp2, w2.lines, w2.totalValuePaisa);
      // 10 @ Rs100 + 30 @ Rs200 = Rs7,000 / 40 = Rs175
      check("10 @ Rs100 then 30 @ Rs200 averages Rs175", (await tx.product.findUniqueOrThrow({ where: { id: w.id } })).latestCostPaisa, 17_500);
      const wItems2 = await tx.purchaseItem.findMany({ where: { purchaseId: wp2.id } });
      await applyAverageCost(tx, costLines(wItems2), []);
      await voidPurchaseEffects(tx, { ...wp2, items: wItems2 }, "verify");
      check("voiding the Rs200 purchase brings it back to Rs100", (await tx.product.findUniqueOrThrow({ where: { id: w.id } })).latestCostPaisa, 10_000);

      // --- 6. statements per purchase must not grow with line count ---------
      // The original code ran an INSERT per line plus two statements per product
      // to re-derive latest cost. On hosted Postgres that is a round-trip each,
      // and a real purchase blew Prisma's 5s interactive-transaction limit
      // (P2028). Writing a 2-line and an 8-line purchase must cost the same.
      console.log("\n6. Work per purchase is flat, not per-line");

      async function writePurchase(lineCount: number) {
        const prods = await Promise.all(
          Array.from({ length: lineCount }, (_, i) =>
            tx.product.create({
              data: { code: `${TAG}-N${lineCount}-${i}`, name: `${TAG} bulk ${lineCount}-${i}` },
            })
          )
        );
        const alloc = allocateLandedCost(
          prods.map((p) => ({ productId: p.id, qtyMilli: 10000, colorId: null, supplierUnitCostPaisa: 5_000 })),
          50_000
        );
        const pur = await tx.purchase.create({
          data: { supplierId: supplier.id, isImport: true, onCredit: true, freightPaisa: 50_000 },
        });

        const before = queryCount;
        await applyAverageCost(tx, [], costLines(alloc.lines));
        await applyPurchaseEffects(tx, pur, alloc.lines, alloc.totalValuePaisa);
        return queryCount - before;
      }

      const twoLines = await writePurchase(2);
      const eightLines = await writePurchase(8);
      console.log(`        (2 lines: ${twoLines} statements · 8 lines: ${eightLines} statements)`);
      check("8-line purchase costs the same as a 2-line one", eightLines, twoLines);
      check("and that cost is a small constant", twoLines <= 7, true);

      // --- Stock locations (client C) + average cost + void -----------------
      console.log("\nL. Receiving into a location; voiding takes it back out of there");
      const wh = await tx.location.create({ data: { name: `${TAG} Warehouse` } });
      const L = await tx.product.create({ data: { code: `${TAG}-L`, name: `${TAG} product L`, latestCostPaisa: 0 } });
      const atLoc = async (locationId: string) =>
        (await tx.stockMovement.aggregate({ _sum: { qtyMilli: true }, where: { productId: L.id, locationId } }))._sum.qtyMilli ?? 0;
      const costL = async () => (await tx.product.findUniqueOrThrow({ where: { id: L.id } })).latestCostPaisa;

      const x = allocateLandedCost([{ productId: L.id, qtyMilli: 10_000, colorId: null, supplierUnitCostPaisa: 10_000 }], 0);
      const purX = await tx.purchase.create({ data: { supplierId: supplier.id } });
      await applyAverageCost(tx, [], costLines(x.lines));
      await applyPurchaseEffects(tx, purX, x.lines, x.totalValuePaisa); // Shop, Rs 100
      // Y is paid in cash on the spot, received into the Warehouse, from a purchase order.
      // The first CASH account is the one applyPurchaseEffects pays from; an empty
      // test database has none, so make one (rolled back with everything else).
      const cash =
        (await tx.moneyAccount.findFirst({ where: { kind: "CASH" }, orderBy: { createdAt: "asc" } })) ??
        (await tx.moneyAccount.create({ data: { name: `${TAG} Cash`, kind: "CASH" } }));
      const cashNow = async () =>
        (await tx.moneyMovement.aggregate({ _sum: { amountPaisa: true }, where: { accountId: cash.id } }))._sum.amountPaisa ?? 0;
      const cashBefore = await cashNow();
      const y = allocateLandedCost([{ productId: L.id, qtyMilli: 30_000, colorId: null, supplierUnitCostPaisa: 20_000 }], 0);
      const purY = await tx.purchase.create({ data: { supplierId: supplier.id, onCredit: false, paidFrom: "CASH" } });
      const po = await tx.purchaseOrder.create({
        data: { vendorName: supplier.name, supplierId: supplier.id, status: "RECEIVED", closedAt: new Date(), purchaseId: purY.id },
      });
      await applyAverageCost(tx, [], costLines(y.lines));
      await applyPurchaseEffects(tx, purY, y.lines, y.totalValuePaisa, wh.id); // Warehouse, Rs 200

      check("received into Warehouse: 30 there, Shop still 10", [await atLoc(wh.id), await atLoc("loc_shop")], [30_000, 10_000]);
      check("10 @ Rs100 + 30 @ Rs200 averages Rs175", await costL(), 17_500);
      check("paying on the spot took Rs 6,000 out of cash", cashBefore - (await cashNow()), 600_000);
      const itemsY = await tx.purchaseItem.findMany({ where: { purchaseId: purY.id } });
      check("the purchase line remembers it went to Warehouse", itemsY.map((it) => it.locationId === wh.id), [true]);
      check(
        "re-receiving it into Shop instead nets −30 Warehouse / +30 Shop",
        [...stockDelta(itemsY, y.lines, "loc_shop")].map(([k, v]) => [k.endsWith(wh.id) ? "warehouse" : "shop", v]),
        [["warehouse", -30_000], ["shop", 30_000]]
      );

      // 25 sold out of the Warehouse: voiding Y would take 30 back out of 5.
      await tx.stockMovement.create({ data: { productId: L.id, type: "SALE_OUT", qtyMilli: -25_000, locationId: wh.id } });
      const voidY = stockDelta(itemsY);
      check("void blocked, naming the location", await findShortProducts(tx, voidY), [`${TAG} product L in ${TAG} Warehouse`]);
      await tx.stockMovement.deleteMany({ where: { productId: L.id, type: "SALE_OUT" } });
      check("nothing short once the sale is gone", await findShortProducts(tx, voidY), []);

      await applyAverageCost(tx, costLines(itemsY), []);
      await voidPurchaseEffects(tx, { ...purY, items: itemsY }, "verify");
      check("void takes the 30 out of the Warehouse, Shop untouched", [await atLoc(wh.id), await atLoc("loc_shop")], [0, 10_000]);
      check("average falls back to X's Rs 100", await costL(), 10_000);
      check("the cash paid comes back", await cashNow(), cashBefore);
      check("the purchase stays on record, VOIDED", (await tx.purchase.findUniqueOrThrow({ where: { id: purY.id } })).status, "VOIDED");
      const poAfter = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } });
      check("its purchase order is Open again", [poAfter.status, poAfter.purchaseId], ["OPEN", null]);

      throw new Rollback(); // never keep any of this
    },
    { maxWait: 15_000, timeout: 60_000 }
  );
} catch (e) {
  if (!(e instanceof Rollback)) throw e;
}

// Prove the rollback actually happened.
const leftover = await prisma.supplier.count({ where: { name: { startsWith: "verify-" } } });
check("\nno fixture data left behind", leftover, 0);

await prisma.$disconnect();
console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
