/**
 * One product through a realistic day across two locations, using the real
 * shipped functions — and after EVERY step the stock in each location, the total,
 * and "locations add up to the total" are checked.
 *
 *   npm run verify:stock-flow
 *
 *   1. purchase 50 into the Warehouse      W 50  S  0  = 50
 *   2. transfer 30 Warehouse → Shop        W 20  S 30  = 50
 *   3. sell 20 from Shop (a bill)          W 20  S 10  = 30
 *   4. customer returns 5 into Shop        W 20  S 15  = 35
 *   5. void the bill (20 back into Shop)   W 20  S 35  = 55
 *   6. adjust −2 in the Warehouse          W 18  S 35  = 53
 *   + a transfer larger than the Warehouse holds is refused and changes nothing.
 *
 * Writes real rows (transfers can't run inside a rolled-back transaction: they
 * open their own), all named "ZZ Test Flow", and removes them at the end; fails if
 * any table's row count differs from the start.
 *
 * Step 4 writes the RETURN_IN movement directly, as returns/actions.ts does — the
 * action itself needs a logged-in user, which a script doesn't have.
 */
import "dotenv/config";

const { prisma } = await import("../src/lib/prisma.ts");
const { getStockMap, getStockAtLocation, getLocationStockMap } = await import("../src/lib/stock.ts");
const { SHOP_LOCATION_ID } = await import("../src/lib/locations.ts");
const { allocateLandedCost, applyPurchaseEffects } = await import("../src/lib/purchasing.ts");
const { writeSaleStock, writeVoidRestock } = await import("../src/lib/billing-effects.ts");
const { createTransfer } = await import("../src/lib/transfers.ts");

let failures = 0;
const check = (label: string, ok: boolean, detail?: unknown) => {
  if (!ok) {
    failures++;
    console.error(`FAIL ${label}${detail === undefined ? "" : `\n     ${JSON.stringify(detail)}`}`);
  } else console.log(`ok   ${label}`);
};
const counts = async () => ({
  product: await prisma.product.count(),
  location: await prisma.location.count(),
  stockMovement: await prisma.stockMovement.count(),
  stockTransfer: await prisma.stockTransfer.count(),
  purchase: await prisma.purchase.count(),
  invoice: await prisma.invoice.count(),
  customer: await prisma.customer.count(),
});

const before = await counts();
const made = { productId: "", locationId: "", purchaseId: "", invoiceId: "", customerId: "", transferIds: [] as string[] };

try {
  const W = await prisma.location.create({ data: { name: "ZZ Test Flow Warehouse" } });
  made.locationId = W.id;
  const P = await prisma.product.create({ data: { code: "ZZTEST-FLOW", name: "ZZ Test Flow product", latestCostPaisa: 10_000 } });
  made.productId = P.id;
  const customer = await prisma.customer.create({ data: { name: "ZZ Test Flow customer" } });
  made.customerId = customer.id;

  // After each step: per location, total, and the locations adding up to the total.
  async function expect(step: string, w: number, s: number) {
    const [atW, atS, total, byLoc] = await Promise.all([
      getStockAtLocation(W.id, [P.id]),
      getStockAtLocation(SHOP_LOCATION_ID, [P.id]),
      getStockMap([P.id]),
      getLocationStockMap([P.id]),
    ]);
    const gotW = atW.byProduct.get(P.id) ?? 0;
    const gotS = atS.byProduct.get(P.id) ?? 0;
    const gotT = total.get(P.id) ?? 0;
    const sumLoc = [...byLoc.values()].reduce((a, b) => a + b, 0);
    check(
      `${step}: Warehouse ${w}, Shop ${s}, total ${w + s}, locations add up`,
      gotW === w * 1000 && gotS === s * 1000 && gotT === (w + s) * 1000 && sumLoc === gotT,
      { warehouse: gotW / 1000, shop: gotS / 1000, total: gotT / 1000, sumOfLocations: sumLoc / 1000 }
    );
  }

  // 1. Purchase 50 into the Warehouse.
  const alloc = allocateLandedCost([{ productId: P.id, qtyMilli: 50_000, colorId: null, supplierUnitCostPaisa: 10_000 }], 0);
  await prisma.$transaction(async (tx) => {
    const pur = await tx.purchase.create({ data: {} });
    made.purchaseId = pur.id;
    await applyPurchaseEffects(tx, pur, alloc.lines, alloc.totalValuePaisa, W.id);
  });
  await expect("1 purchase into Warehouse", 50, 0);

  // 2. Transfer 30 to Shop.
  const t = await createTransfer({ fromLocationId: W.id, toLocationId: SHOP_LOCATION_ID, items: [{ productId: P.id, qty: 30 }] }, "verify");
  if (t.ok) made.transferIds.push(t.id);
  check("2 transfer saved", t.ok, t);
  await expect("2 transfer Warehouse → Shop", 20, 30);

  // A transfer bigger than the Warehouse holds is refused and changes nothing.
  const tooBig = await createTransfer({ fromLocationId: W.id, toLocationId: SHOP_LOCATION_ID, items: [{ productId: P.id, qty: 21 }] }, "verify");
  check("2b transfer of 21 (only 20 there) refused", !tooBig.ok && tooBig.error.startsWith("Only 20"), tooBig);
  await expect("2b nothing changed", 20, 30);

  // 3. Sell 20 from Shop.
  const line = { productId: P.id, description: null, unit: "pcs", qtyMilli: 20_000, colorId: null, ratePaisa: 15_000, unitCostPaisa: 10_000, isSample: false };
  await prisma.$transaction(async (tx) => {
    const inv = await tx.invoice.create({ data: { customerId: customer.id, items: { create: [{ ...line, locationId: SHOP_LOCATION_ID }] } } });
    made.invoiceId = inv.id;
    await writeSaleStock(tx, inv.id, [line], SHOP_LOCATION_ID);
  });
  await expect("3 sell 20 from Shop", 20, 10);

  // 4. Customer returns 5 into Shop.
  await prisma.stockMovement.create({
    data: { productId: P.id, type: "RETURN_IN", qtyMilli: 5_000, locationId: SHOP_LOCATION_ID, unitCostPaisa: 10_000, reason: "ZZ Test Flow return" },
  });
  await expect("4 return 5 into Shop", 20, 15);

  // 5. Void the bill: its stored lines say Shop, so the 20 go back into Shop.
  await prisma.$transaction(async (tx) => {
    const inv = await tx.invoice.findUniqueOrThrow({ where: { id: made.invoiceId }, include: { items: true } });
    await writeVoidRestock(tx, inv.id, inv.number, inv.items);
  });
  await expect("5 void the bill", 20, 35);

  // 6. Adjust −2 in the Warehouse.
  await prisma.stockMovement.create({
    data: { productId: P.id, type: "ADJUST", qtyMilli: -2_000, locationId: W.id, unitCostPaisa: 10_000, reason: "ZZ Test Flow miscount" },
  });
  await expect("6 adjust −2 in Warehouse", 18, 35);
} catch (e) {
  failures++;
  console.error("ERROR", e);
} finally {
  // Children before parents: movements point at the transfer, purchase, invoice and location.
  if (made.productId) await prisma.stockMovement.deleteMany({ where: { productId: made.productId } });
  if (made.transferIds.length) await prisma.stockTransfer.deleteMany({ where: { id: { in: made.transferIds } } });
  if (made.purchaseId) {
    await prisma.purchaseItem.deleteMany({ where: { purchaseId: made.purchaseId } });
    await prisma.purchase.deleteMany({ where: { id: made.purchaseId } });
  }
  if (made.invoiceId) {
    await prisma.invoiceItem.deleteMany({ where: { invoiceId: made.invoiceId } });
    await prisma.invoice.deleteMany({ where: { id: made.invoiceId } });
  }
  if (made.customerId) await prisma.customer.deleteMany({ where: { id: made.customerId } });
  if (made.productId) await prisma.product.deleteMany({ where: { id: made.productId } });
  if (made.locationId) await prisma.location.deleteMany({ where: { id: made.locationId } });
  const after = await counts();
  check("cleanup: every table back to its starting row count", JSON.stringify(before) === JSON.stringify(after), { before, after });
  await prisma.$disconnect();
}

if (failures) {
  console.error(`\n${failures} FAILED — leftovers are named "ZZ Test Flow"`);
  process.exit(1);
}
