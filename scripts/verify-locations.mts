/**
 * Checks stock per location (src/lib/stock.ts) on the real database.
 *
 *   npm run verify:locations
 *
 * 1. Invariant on the live data: for every product (and product + color), the
 *    stock in all locations adds up to exactly the total the app has always shown.
 * 2. With a temporary second location ("ZZ Test Location") holding 7 units of one
 *    product: the total goes up by 7, Shop is unchanged, the new place shows 7, and
 *    the invariant still holds. The test data is removed afterwards and every row
 *    count is checked against the start.
 */
import "dotenv/config";

const { prisma } = await import("../src/lib/prisma.ts");
const { getStockMap, getColorStockMap, getLocationStockMap, getStockAtLocation } = await import("../src/lib/stock.ts");
const { SHOP_LOCATION_ID, locStockKey } = await import("../src/lib/locations.ts");
const { stockKey } = await import("../src/lib/variants.ts");
const { listLocations } = await import("../src/lib/products.ts");
const { createTransfer } = await import("../src/lib/transfers.ts");

let failures = 0;
const check = (label: string, ok: boolean, detail?: unknown) => {
  if (!ok) {
    failures++;
    console.error(`FAIL ${label}${detail === undefined ? "" : `\n     ${JSON.stringify(detail)}`}`);
  } else console.log(`ok   ${label}`);
};

/** Sum the per-location map back up to per-product and per-product+color. */
async function invariant(label: string) {
  const [total, byColor, byLoc] = await Promise.all([getStockMap(), getColorStockMap(), getLocationStockMap()]);
  const sumProduct = new Map<string, number>();
  const sumColor = new Map<string, number>();
  for (const [k, q] of byLoc) {
    const [productId, colorId] = k.split("|");
    sumProduct.set(productId, (sumProduct.get(productId) ?? 0) + q);
    const ck = stockKey(productId, colorId || null);
    sumColor.set(ck, (sumColor.get(ck) ?? 0) + q);
  }
  const diffP = [...total].filter(([id, q]) => (sumProduct.get(id) ?? 0) !== q);
  const diffC = [...byColor].filter(([k, q]) => (sumColor.get(k) ?? 0) !== q);
  check(`${label}: locations add up to every product total (${total.size} products)`, diffP.length === 0, diffP.slice(0, 5));
  check(`${label}: locations add up to every product+color total (${byColor.size} figures)`, diffC.length === 0, diffC.slice(0, 5));
}

const counts = async () => ({
  location: await prisma.location.count(),
  stockMovement: await prisma.stockMovement.count(),
  stockTransfer: await prisma.stockTransfer.count(),
});
const before = await counts();
let tempLocationId = "";
let tempMovementId = "";
const transferIds: string[] = [];

try {
  // 1. Live data.
  await invariant("live");
  const locs = await listLocations();
  check("Shop exists and is listed first", locs[0]?.id === SHOP_LOCATION_ID && locs[0]?.name === "Shop", locs);

  // 2. A second location with stock in it.
  const product = await prisma.product.findFirstOrThrow({ where: { active: true, colors: { none: {} } }, orderBy: { code: "asc" }, select: { id: true, code: true } });
  const totalBefore = (await getStockMap([product.id])).get(product.id) ?? 0;
  const shopBefore = (await getStockAtLocation(SHOP_LOCATION_ID, [product.id])).byProduct.get(product.id) ?? 0;

  const temp = await prisma.location.create({ data: { name: "ZZ Test Location" } });
  tempLocationId = temp.id;
  const mv = await prisma.stockMovement.create({
    data: { productId: product.id, type: "ADJUST", qtyMilli: 7000, locationId: temp.id, reason: "verify-locations test" },
  });
  tempMovementId = mv.id;

  const totalAfter = (await getStockMap([product.id])).get(product.id) ?? 0;
  const shopAfter = await getStockAtLocation(SHOP_LOCATION_ID, [product.id]);
  const tempAt = await getStockAtLocation(temp.id, [product.id]);
  const byLoc = await getLocationStockMap([product.id]);
  check(`${product.code}: total went up by exactly 7`, totalAfter - totalBefore === 7000, { totalBefore, totalAfter });
  check(`${product.code}: Shop unchanged`, (shopAfter.byProduct.get(product.id) ?? 0) === shopBefore, { shopBefore, shopAfter: shopAfter.byProduct.get(product.id) });
  check(`${product.code}: the new location holds 7`, tempAt.byProduct.get(product.id) === 7000 && tempAt.byColor.get(stockKey(product.id, null)) === 7000, [...tempAt.byColor]);
  check(`${product.code}: per-location map has both places`, byLoc.get(locStockKey(product.id, null, temp.id)) === 7000 && (byLoc.get(locStockKey(product.id, null, SHOP_LOCATION_ID)) ?? 0) === shopBefore, [...byLoc]);
  await invariant("with a second location");

  // 3. Transfers (step 3): move 3 of the 7 from the test location to Shop.
  const allTotals = async () => JSON.stringify([[...(await getStockMap())].sort(), [...(await getColorStockMap())].sort()]);
  const totalsBefore = await allTotals();
  const moved = await createTransfer({ fromLocationId: temp.id, toLocationId: SHOP_LOCATION_ID, items: [{ productId: product.id, qty: 3 }] }, "verify");
  check("transfer: saved", moved.ok, moved);
  if (moved.ok) transferIds.push(moved.id);
  check("transfer: NO product's total changed (all products, all colors)", (await allTotals()) === totalsBefore);
  const shopNow = (await getStockAtLocation(SHOP_LOCATION_ID, [product.id])).byProduct.get(product.id) ?? 0;
  const tempNow = (await getStockAtLocation(temp.id, [product.id])).byProduct.get(product.id) ?? 0;
  check(`transfer: Shop +3, test location 7 → 4`, shopNow - shopBefore === 3000 && tempNow === 4000, { shopBefore, shopNow, tempNow });
  if (moved.ok) {
    const mvs = await prisma.stockMovement.findMany({ where: { transferId: moved.id }, select: { qtyMilli: true, locationId: true, type: true } });
    check("transfer: two TRANSFER movements, −3 out and +3 in", mvs.length === 2 && mvs.every((m) => m.type === "TRANSFER") && mvs.reduce((s, m) => s + m.qtyMilli, 0) === 0, mvs);
  }

  const movementsBefore = await prisma.stockMovement.count();
  const tooMuch = await createTransfer({ fromLocationId: temp.id, toLocationId: SHOP_LOCATION_ID, items: [{ productId: product.id, qty: 5 }] }, "verify");
  check("refused: more than is there ('Only 4 … in ZZ Test Location')", !tooMuch.ok && tooMuch.error.startsWith("Only 4") && tooMuch.error.includes("ZZ Test Location"), tooMuch);
  const split = await createTransfer(
    { fromLocationId: temp.id, toLocationId: SHOP_LOCATION_ID, items: [{ productId: product.id, qty: 3 }, { productId: product.id, qty: 3 }] },
    "verify"
  );
  check("refused: 3 + 3 on two lines is 6, not 'two lots of 3'", !split.ok && split.error.startsWith("Only 4"), split);
  const same = await createTransfer({ fromLocationId: temp.id, toLocationId: temp.id, items: [{ productId: product.id, qty: 1 }] }, "verify");
  check("refused: from and to are the same", !same.ok, same);
  check("refused transfers wrote nothing", (await prisma.stockMovement.count()) === movementsBefore);
  await invariant("after transfers");

  // The database refuses to delete a location that has stock history.
  const refused = await prisma.location.delete({ where: { id: temp.id } }).then(() => false, () => true);
  check("a location with stock history can't be deleted", refused);
} catch (e) {
  failures++;
  console.error("ERROR", e);
} finally {
  if (transferIds.length) {
    await prisma.stockMovement.deleteMany({ where: { transferId: { in: transferIds } } });
    await prisma.stockTransfer.deleteMany({ where: { id: { in: transferIds } } });
  }
  if (tempMovementId) await prisma.stockMovement.deleteMany({ where: { id: tempMovementId } });
  if (tempLocationId) await prisma.location.deleteMany({ where: { id: tempLocationId } });
  const after = await counts();
  check("cleanup: row counts back to the start", JSON.stringify(before) === JSON.stringify(after), { before, after });
  await prisma.$disconnect();
}

if (failures) {
  console.error(`\n${failures} FAILED`);
  process.exit(1);
}
