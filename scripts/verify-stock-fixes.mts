/**
 * Stock, returns, products and categories: the bugs found in the January 2027 hunt
 * can't come back (S1 to S18).
 *
 *   npm run verify:stock-fixes
 *
 * Runs the real save actions. Writes its own records and removes them at the end.
 * LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:stock-fixes only runs against a local database. Set TEST_DATABASE_URL to one.");
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.DIRECT_URL = url;
process.env.AUTH_SECRET ??= randomBytes(24).toString("hex");

const signedIn: { user?: { id: string; name: string; username: string; role: string } } = {};
(globalThis as Record<string, unknown>).__safetySignedIn = signedIn;
const STUBS: Record<string, string> = { "@/lib/guards": "./safety-guards-stub.cjs", "next/cache": "./next-cache-stub.cjs" };
registerHooks({
  resolve: (specifier, context, next) =>
    STUBS[specifier]
      ? { url: new URL(STUBS[specifier], import.meta.url).href, format: "commonjs", shortCircuit: true }
      : next(specifier, context),
});

const { prisma } = await import("../src/lib/prisma.js");
const { createInvoice, editInvoice, voidInvoice } = await import("../src/app/(app)/billing/actions.js");
const { createReturn, getReturnBills } = await import("../src/app/(app)/returns/actions.js");
const { createProduct, deleteProduct, recordMovement, updateProduct } = await import("../src/app/(app)/products/actions.js");
const { createColor, createUnit, deleteColor } = await import("../src/app/(app)/categories/actions.js");
const { createPurchase, updatePurchase } = await import("../src/app/(app)/purchases/actions.js");
const { saveQuotation } = await import("../src/app/(app)/quotations/actions.js");
const { getCustomerBalance } = await import("../src/lib/receivables.js");
const { removeStockEntries } = await import("../src/lib/stock-entry-list.js");
const { createTransfer } = await import("../src/lib/transfers.js");
const { getIncomeStatement } = await import("../src/lib/reports.js");
const { planImport } = await import("../src/lib/product-import.js");
const { applyImport, loadCatalog, undoImport } = await import("../src/lib/product-import-db.js");
const { problemRowsSheet, templateSheets, toSheet } = await import("../src/lib/sheet-file.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
async function section(title: string, run: () => Promise<void>) {
  console.log(title);
  try {
    await run();
  } catch (e) {
    failures++;
    console.log(`  FAIL  stopped: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
  }
}

type Result = { ok: boolean; error?: string };
const T = `zzstock${Date.now().toString(36)}`;
const started = new Date();
const user = await prisma.user.create({ data: { name: T, username: T, passwordHash: "x", role: "OWNER" } });
signedIn.user = { id: user.id, name: T, username: T, role: "OWNER" };
const category = await prisma.category.create({ data: { name: `${T} cat`, unitId: "unit_piece" } });
const red = await prisma.color.create({ data: { name: `${T} Red`, hex: "#ff0000" } });
const blue = await prisma.color.create({ data: { name: `${T} Blue`, hex: "#0000ff" } });
const shop = await prisma.location.findUniqueOrThrow({ where: { id: "loc_shop" } });
const store = await prisma.location.create({ data: { name: `${T} store` } });

const fd = (o: Record<string, string | string[]>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) for (const x of [v].flat()) f.append(k, x);
  return f;
};
let n = 0;
const newCustomer = () => prisma.customer.create({ data: { name: `${T} c${++n}` } });
const move = (productId: string, kind: string, qty: number, extra: Record<string, string> = {}): Promise<Result> =>
  recordMovement(fd({ productId, kind, qty: String(qty), ...extra }));
const must = <R extends Result>(r: R): R => {
  if (!r.ok) throw new Error(`set-up save refused: ${JSON.stringify(r)}`);
  return r;
};
/** A product at Rs `cost`, with `qty` added as stock (of each color). */
async function newProduct(qty: number, cost: number, colorIds: string[] = []) {
  const p = await prisma.product.create({
    data: {
      code: `${T}-${++n}`, name: category.name, size: `${T} s${n}`, categoryId: category.id, latestCostPaisa: cost * 100,
      colors: { create: colorIds.map((colorId) => ({ colorId })) },
    },
  });
  for (const c of colorIds.length ? colorIds : [""]) if (qty) must(await move(p.id, "ADD_STOCK", qty, c ? { colorId: c } : {}));
  return p;
}
type Product = Awaited<ReturnType<typeof newProduct>>;
const edit = (p: Product, extra: Record<string, string | string[]> = {}): Promise<Result> =>
  updateProduct(fd({ productId: p.id, categoryId: category.id, size: p.size!, minStock: "0", ...extra }));
const stock = async (productId: string, where: object = {}) =>
  ((await prisma.stockMovement.aggregate({ where: { productId, ...where }, _sum: { qtyMilli: true } }))._sum.qtyMilli ?? 0) / 1000;
const costOf = async (id: string) => (await prisma.product.findUniqueOrThrow({ where: { id } })).latestCostPaisa / 100;
const owes = async (id: string) => (await getCustomerBalance(id)) / 100;
type Item = { productId?: string; description?: string; colorId?: string; qty: number; rateRs: number; costRs?: number; isSample?: boolean };
async function bill(customerId: string, items: Item[], extra: object = {}): Promise<string> {
  const r = await createInvoice({ customerId, items, payments: [], confirmBelowCost: true, ...extra });
  if (!r.ok) throw new Error(`bill refused: ${JSON.stringify(r)}`);
  return (r as { invoiceId: string }).invoiceId;
}
const giveBack = (customerId: string, items: Item[], extra: object = {}): Promise<Result & { moreThanSold?: string }> =>
  createReturn({ customerId, refundMethod: "CREDIT_TO_ACCOUNT", items, ...extra });
const voidBill = (invoiceId: string): Promise<Result> => voidInvoice(fd({ invoiceId, reason: "test reason" }));
const profit = async () => {
  const s = (await getIncomeStatement(new Date(Date.now() - 864e5), new Date(Date.now() + 864e5))).statement;
  return { net: s.netPaisa / 100, loss: s.stockLossPaisa / 100 };
};
const buy = (productId: string, qty: number, costRs: number, extra: object = {}) =>
  ({ paidBy: "CASH", items: [{ productId, qty, unitCostRs: costRs }], ...extra });

try {
  await section("S1. A product page left open", async () => {
    const p = await newProduct(10, 100);
    must((await createPurchase(buy(p.id, 30, 200))) as Result);
    check("the purchase moved the average cost", await costOf(p.id), 175);
    check("saving the old page keeps it", [(await edit(p, { latestCostRs: "100", loadedCostRs: "100", model: "x" })).ok, await costOf(p.id)], [true, 175]);
    check("typing a new cost over an old one is refused", [(await edit(p, { latestCostRs: "120", loadedCostRs: "100" })).ok, await costOf(p.id)], [false, 175]);
    check("an empty cost box changes nothing", [(await edit(p, { latestCostRs: "", loadedCostRs: "175" })).ok, await costOf(p.id)], [true, 175]);
    check("a typed cost is saved", [(await edit(p, { latestCostRs: "180", loadedCostRs: "175" })).ok, await costOf(p.id)], [true, 180]);
    check("so is a cost of 0", [(await edit(p, { latestCostRs: "0", loadedCostRs: "180" })).ok, await costOf(p.id)], [true, 0]);
    check("and one sent without the page (AI tools)", [(await edit(p, { latestCostRs: "90" })).ok, await costOf(p.id)], [true, 90]);
    const log = await prisma.auditLog.findMany({ where: { entityId: p.id, action: "PRODUCT_EDIT", summary: { contains: "cost Rs 175.00 → Rs 180.00" } } });
    check("the Activity log has the old and the new cost", log.length, 1);
  });

  await section("S2. A loss stays a loss", async () => {
    const p = await newProduct(0, 100);
    must((await createPurchase(buy(p.id, 10, 100))) as Result);
    const purchase = await prisma.purchase.findFirstOrThrow({ where: { items: { some: { productId: p.id } } } });
    const a = await profit();
    must(await move(p.id, "ADJUST", -2, { reason: "Broken" }));
    check("2 broken is a loss of 200", (await profit()).loss - a.loss, 200);
    must((await updatePurchase({ purchaseId: purchase.id, ...buy(p.id, 10, 100), notes: "changed" })) as Result);
    check("still, after the purchase is edited", (await profit()).loss - a.loss, 200);

    const q = await newProduct(10, 100);
    const c = await newCustomer();
    const sale = { customerId: c.id, items: [{ productId: q.id, qty: 1, rateRs: 300 }], payments: [] };
    const id = await bill(c.id, sale.items);
    const b = await profit();
    must(await move(q.id, "ADJUST", -2, { reason: "Broken" }));
    must((await editInvoice({ invoiceId: id, ...sale, items: [{ productId: q.id, qty: 1, rateRs: 310 }] })) as Result);
    check("still, after the bill is edited", (await profit()).loss - b.loss, 200);

    const r = await newProduct(50, 100);
    must(await move(r.id, "RETURN_IN", 48));
    must(await move(r.id, "SAMPLE_OUT", 48));
    const pair = (await prisma.stockMovement.findMany({ where: { productId: r.id, type: { not: "ADJUST" } } })).map((m) => m.id);
    must(await move(r.id, "ADJUST", -10, { reason: "Broken" }));
    const before = await profit();
    check("a pair can't go when a later loss hangs on it", typeof (await removeStockEntries(pair, "test", { id: user.id, username: T })), "string");
    check("and profit is as it was", await profit(), before);
    await bill(c.id, [{ productId: r.id, qty: 1, rateRs: 300 }]);
    must(await move(r.id, "RETURN_IN", 7));
    must(await move(r.id, "ADJUST", -7));
    const later = (await prisma.stockMovement.findMany({ where: { productId: r.id, qtyMilli: { in: [7000, -7000] } } })).map((m) => m.id);
    check("any other pair still goes", await removeStockEntries(later, "test", { id: user.id, username: T }), null);
  });

  await section("S3, S11. Typing stock by hand", async () => {
    const p = await newProduct(5, 100);
    must(await move(p.id, "RETURN_IN", 48));
    check("Return in with a minus is refused", [(await move(p.id, "RETURN_IN", -48)).ok, await stock(p.id)], [false, 53]);
    check("Adjust takes it out", [(await move(p.id, "ADJUST", -48)).ok, await stock(p.id)], [true, 5]);
    check("a sample of more than there is is refused", [(await move(p.id, "SAMPLE_OUT", 50)).ok, await stock(p.id)], [false, 5]);
    check("so is an Adjust", [(await move(p.id, "ADJUST", -6)).ok, await stock(p.id)], [false, 5]);
    check("it looks at the one location", (await move(p.id, "SAMPLE_OUT", 1, { locationId: store.id })).ok, false);
    const two = await Promise.all([move(p.id, "SAMPLE_OUT", 3), move(p.id, "ADJUST", -3)]);
    check("of two at the same moment one is refused", [two.filter((r) => r.ok).length, await stock(p.id)], [1, 2]);
    check("everything on the shelf can go", [(await move(p.id, "SAMPLE_OUT", 2)).ok, await stock(p.id)], [true, 0]);
    await prisma.stockMovement.create({ data: { productId: p.id, locationId: shop.id, type: "ADJUST", qtyMilli: -5000, unitCostPaisa: 100, reason: "old record" } });
    check("stock already below zero can be brought up part of the way", [(await move(p.id, "ADJUST", 3)).ok, await stock(p.id)], [true, -2]);
  });

  await section("S4. What a return can give back", async () => {
    const c = await newCustomer();
    const p = await newProduct(30, 100);
    const id = await bill(c.id, [{ productId: p.id, qty: 10, rateRs: 1000 }, { productId: p.id, qty: 2, rateRs: 0, isSample: true }], { discountRs: 1000 });
    check("the bill is 9,000", await owes(c.id), 9000);
    const back = (qty: number, rateRs: number, extra = {}) => giveBack(c.id, [{ productId: p.id, qty, rateRs }], { invoiceId: id, ...extra });
    check("12,000 is refused, even as cash", [(await back(12, 1000)).ok, (await back(1, 10000, { refundMethod: "CASH_REFUND" })).ok, await owes(c.id)], [false, false, 9000]);
    check("the form fills in the rate after discount", ((await getReturnBills(c.id))[0] as { rates?: Record<string, number> }).rates?.[p.id], 900);
    check("4 at that rate saves", [(await back(4, 900)).ok, await owes(c.id)], [true, 5400]);
    check("then 6 more at a higher rate is refused", (await back(6, 901)).ok, false);
    check("and at the right rate saves, to exactly nothing owed", [(await back(6, 900)).ok, await owes(c.id)], [true, 0]);
    check("the free samples can come back for nothing", (await back(2, 0)).ok, true);
    check("without a bill there is no limit", (await giveBack(c.id, [{ productId: p.id, qty: 1, rateRs: 5000 }], { confirmMoreThanSold: true })).ok, true);
  });

  await section("S5. Custom items", async () => {
    const c = await newCustomer();
    const pipe = (description: string, qty: number): Item[] => [{ description, qty, rateRs: 1000, costRs: 500 }];
    const id = await bill(c.id, pipe("Steel pipe", 5));
    check("a name that isn't on the bill is refused", [(await giveBack(c.id, pipe("Steel pipes", 1), { invoiceId: id })).ok, await owes(c.id)], [false, 5000]);
    check("the right name saves, capitals or not", (await giveBack(c.id, pipe(" steel PIPE ", 1), { invoiceId: id })).ok, true);
    check("more than sold is refused", (await giveBack(c.id, pipe("Steel pipe", 5), { invoiceId: id })).ok, false);
    const d = await newCustomer();
    const loose = await bill(d.id, pipe("Steel pipe", 5));
    must(await giveBack(d.id, pipe("Steel pipe", 5)));
    check("after a return with no bill named, the bill can't be voided", [(await voidBill(loose)).ok, await owes(d.id)], [false, 0]);
    const other = await bill(d.id, pipe("Cable", 5));
    check("a bill with other goods can", (await voidBill(other)).ok, true);
  });

  await section("S6, S15. Deleting a product", async () => {
    const c = await newCustomer();
    const p = await newProduct(0, 100);
    const q = must((await saveQuotation({ customerId: c.id, items: [{ productId: p.id, qty: 2, rateRs: 100 }] })) as Result & { quotationId: string });
    must(await deleteProduct(fd({ productId: p.id })));
    check("its line on a quotation keeps the product", (await prisma.quotationItem.findFirstOrThrow({ where: { quotationId: q.quotationId } })).productId, p.id);
    const o = await newProduct(0, 100);
    const po = await prisma.purchaseOrder.create({ data: { vendorName: T, items: { create: [{ description: "x", qtyMilli: 1000, ratePaisa: 1, productId: o.id }] } } });
    must(await deleteProduct(fd({ productId: o.id })));
    check("so does a purchase order", (await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: po.id } })).productId, o.id);
    const held = await newProduct(7, 1000);
    check("with stock it is refused", [(await deleteProduct(fd({ productId: held.id }))).ok, (await prisma.product.findUniqueOrThrow({ where: { id: held.id } })).active], [false, true]);
    must(await move(held.id, "ADJUST", -7));
    check("at zero it is hidden", [(await deleteProduct(fd({ productId: held.id }))).ok, (await prisma.product.findUniqueOrThrow({ where: { id: held.id } })).active], [true, false]);
    const unused = await newProduct(0, 0);
    check("never used, it is deleted", [(await deleteProduct(fd({ productId: unused.id }))).ok, await prisma.product.count({ where: { id: unused.id } })], [true, 0]);
  });

  await section("S7. Stock in no color", async () => {
    const c = await newCustomer();
    const p = await newProduct(10, 100);
    const id = await bill(c.id, [{ productId: p.id, qty: 10, rateRs: 300 }]);
    must(await edit(p, { colorIds: [red.id, blue.id] }));
    must(await voidBill(id));
    check("a voided bill left 10 in no color", await stock(p.id, { colorId: null }), 10);
    const transfer = (qty: number) => createTransfer({ fromLocationId: shop.id, toLocationId: store.id, items: [{ productId: p.id, qty }] }, T);
    check("it can be moved", [(await transfer(4)).ok, await stock(p.id, { locationId: store.id })], [true, 4]);
    check("not more than there is", (await transfer(7)).ok, false);
    check("no more can be added to no color", [(await move(p.id, "ADD_STOCK", 1)).ok, (await move(p.id, "ADJUST", 1)).ok], [false, false]);
    check("nor taken out past zero", (await move(p.id, "ADJUST", -7)).ok, false);
    const before = (await profit()).net;
    check("it can be taken out", [(await move(p.id, "ADJUST", -6)).ok, (await move(p.id, "ADJUST", -4, { locationId: store.id })).ok], [true, true]);
    check("and put in a color, with no change in profit", [(await move(p.id, "ADJUST", 10, { colorId: red.id })).ok, await stock(p.id), (await profit()).net - before], [true, 10, 0]);
    check("then a color has to be picked again", [(await move(p.id, "ADJUST", -1)).ok, (await transfer(1)).ok], [false, false]);

    const q = await newProduct(0, 100, [red.id, blue.id]);
    await prisma.stockMovement.createMany({
      data: [[shop.id, -5000], [store.id, 5000]].map(([locationId, qtyMilli]) => ({ productId: q.id, colorId: red.id, locationId: String(locationId), type: "ADJUST" as const, qtyMilli: Number(qtyMilli), unitCostPaisa: 100 })),
    });
    check("a color at −5 here and +5 there can't be removed", (await edit(q, { colorIds: [blue.id] })).ok, false);
    must(await move(q.id, "ADJUST", 5, { colorId: red.id }));
    must(await move(q.id, "ADJUST", -5, { colorId: red.id, locationId: store.id }));
    check("at zero everywhere it can", (await edit(q, { colorIds: [blue.id] })).ok, true);

    let stuck = 0;
    for (let i = 0; i < 5; i++) {
      const r = await newProduct(0, 100);
      await Promise.all([edit(r, { colorIds: [red.id] }), move(r.id, "ADD_STOCK", 5)]);
      const colors = await prisma.productColor.count({ where: { productId: r.id } });
      if (colors && (await stock(r.id, { colorId: null }))) stuck++;
    }
    check("adding colors while stock arrives never strands it", stuck, 0);
  });

  await section("S8. Signs in a name", async () => {
    const add = (size: string): Promise<Result> => createProduct(fd({ categoryId: category.id, size, minStock: "0" }));
    must(await add(`${T}50mm`));
    check("50% and 5_mm are not 50mm", [(await add(`${T}50%`)).ok, (await add(`${T}5_mm`)).ok], [true, true]);
    check("50MM is", (await add(`${T}50MM`)).ok, false);
    must(await add(`${T}3\\4`));
    check("3\\4 can't be added twice", (await add(`${T}3\\4`)).ok, false);
    must(await createColor(fd({ name: `${T}Sky`, hex: "#111111" })));
    check("the same for a color", [(await createColor(fd({ name: `${T}S_y`, hex: "#111111" }))).ok, (await createColor(fd({ name: `${T}SKY`, hex: "#111111" }))).ok], [true, false]);
    const unit = await createUnit(fd({ name: `${T} %`, short: "%" }));
    check("and a unit called %", unit.ok || unit.error, true);
  });

  await section("S10. The color on the bill", async () => {
    const c = await newCustomer();
    const p = await newProduct(10, 100, [red.id, blue.id]);
    const id = await bill(c.id, [{ productId: p.id, colorId: blue.id, qty: 5, rateRs: 300 }]);
    const back = (colorId: string, qty: number) => giveBack(c.id, [{ productId: p.id, colorId, qty, rateRs: 300 }], { invoiceId: id });
    check("5 blue sold can't come back red", [(await back(red.id, 5)).ok, await stock(p.id, { colorId: red.id })], [false, 10]);
    check("blue can", (await back(blue.id, 5)).ok, true);
    const q = await newProduct(10, 100);
    const plain = await bill(c.id, [{ productId: q.id, qty: 10, rateRs: 300 }]);
    must(await edit(q, { colorIds: [red.id, blue.id] }));
    check("sold before it had colors, any color can", (await giveBack(c.id, [{ productId: q.id, colorId: red.id, qty: 5, rateRs: 300 }, { productId: q.id, colorId: blue.id, qty: 5, rateRs: 300 }], { invoiceId: plain })).ok, true);
  });

  await section("S12. An old bill kept for reference only", async () => {
    const c = await newCustomer();
    const p = await newProduct(0, 100);
    const id = await bill(c.id, [{ productId: p.id, qty: 5, rateRs: 300 }], { isOld: true, recordOnly: true });
    check("nothing can be returned against it", (await giveBack(c.id, [{ productId: p.id, qty: 1, rateRs: 300 }], { invoiceId: id })).ok, false);
    const loose = await giveBack(c.id, [{ productId: p.id, qty: 1, rateRs: 300 }]);
    check("without a bill it asks first", [loose.ok, Boolean(loose.moreThanSold), await owes(c.id)], [false, true, 0]);
  });

  await section("S13. Voiding two bills around one return", async () => {
    const c = await newCustomer();
    const p = await newProduct(20, 100);
    const items = [{ productId: p.id, qty: 10, rateRs: 300 }];
    const a = await bill(c.id, items);
    must(await giveBack(c.id, [{ productId: p.id, qty: 5, rateRs: 300 }]));
    const b = await bill(c.id, items);
    check("the first goes, the second is refused", [(await voidBill(a)).ok, (await voidBill(b)).ok], [true, false]);
    check("stock and balance count the return once", [await stock(p.id), await owes(c.id)], [15, 1500]);
    const d = await newCustomer();
    must(await giveBack(d.id, [{ productId: p.id, qty: 5, rateRs: 300 }], { confirmMoreThanSold: true }));
    check("a return of older goods doesn't hold back a new bill", (await voidBill(await bill(d.id, items))).ok, true);
  });

  await section("S14. Goods sold at no cost", async () => {
    const c = await newCustomer();
    const p = await newProduct(5, 0);
    const id = await bill(c.id, [{ productId: p.id, qty: 5, rateRs: 300 }]);
    must((await createPurchase(buy(p.id, 5, 80))) as Result);
    const before = (await profit()).net;
    must(await giveBack(c.id, [{ productId: p.id, qty: 5, rateRs: 300 }], { invoiceId: id }));
    check("coming back takes off the sale and nothing else", (await profit()).net - before, -1500);
  });

  await section("S16. A color on other papers", async () => {
    const c = await newCustomer();
    const green = await prisma.color.create({ data: { name: `${T} Green`, hex: "#00ff00" } });
    const p = await newProduct(0, 100, [green.id, blue.id]);
    const q = must((await saveQuotation({ customerId: c.id, items: [{ productId: p.id, colorId: green.id, qty: 2, rateRs: 100 }] })) as Result & { quotationId: string });
    must(await edit(p, { colorIds: [blue.id] }));
    check("a color on a quotation can't be deleted", [(await deleteColor(fd({ colorId: green.id }))).ok, (await prisma.quotationItem.findFirstOrThrow({ where: { quotationId: q.quotationId } })).colorId], [false, green.id]);
    const plain = await prisma.color.create({ data: { name: `${T} Plain`, hex: "#00ff00" } });
    check("an unused one can", (await deleteColor(fd({ colorId: plain.id }))).ok, true);

    const sheet = { headers: ["category", "unit", "size", "stock"], rows: [{ line: 2, cells: [`${T} imp`, "Piece", "1", "5"] }] };
    const imp = await applyImport(planImport(sheet, await loadCatalog()), { fileName: T, username: T });
    const made = await prisma.product.findFirstOrThrow({ where: { importId: imp.importId } });
    const po = await prisma.purchaseOrder.create({ data: { vendorName: T, items: { create: [{ description: "x", qtyMilli: 1000, ratePaisa: 1, productId: made.id }] } } });
    check("an import on a purchase order can't be undone", (await undoImport(imp.importId, T)).ok, false);
    await prisma.purchaseOrder.delete({ where: { id: po.id } });
    check("off it, it can", (await undoImport(imp.importId, T)).ok, true);
  });

  await section("S17. Several people adding products at once", async () => {
    const r = await Promise.all([1, 2, 3, 4].map((i) => createProduct(fd({ categoryId: category.id, size: `${T} at once ${i}`, minStock: "0" }))));
    check("all are saved", r.map((x) => x.ok), [true, true, true, true]);
  });

  await section("S18. Import files", async () => {
    const catalog = await loadCatalog();
    for (const name of ["گودام", "Low", "Opening"]) {
      const at = { ...catalog, locations: [{ id: "loc_shop", name: "Shop" }, { id: "x", name }] };
      const lists = { units: [], categories: [], brands: [], colors: [], locations: ["Shop", name] };
      const headers = templateSheets(lists)[0].data[0].map(String);
      const cells = headers.map((h) => (h === "category" ? `${T} new` : h === "unit" ? "Piece" : h === `${name} stock` ? "7" : h === "low_stock" ? "2" : ""));
      const plan = planImport(toSheet([headers, cells]), at);
      check(`the template works with a location called ${name}`, [plan.fileErrors, plan.products[0]?.stock, plan.products[0]?.minStockMilli], [[], [{ color: null, locationId: "x", openingMilli: 7000 }], 2000]);
    }
    const sheet = toSheet([["category", "unit", "size"], [`${T} new`, "Piece", new Date("2026-07-29")]]);
    const first = planImport(sheet, catalog);
    const fix = problemRowsSheet(sheet, first.rows, { retypeDates: true });
    const again = planImport(toSheet(fix.data), catalog);
    check("a size Excel turned into a date is refused again from the file of rows to fix", [first.canImport, again.canImport, again.summary.errorRows], [false, false, 1]);
    const big = (stock: string, cost: string) => planImport(toSheet([["category", "unit", "stock", "cost_rs"], [`${T} new`, "Piece", stock, cost]]), catalog).canImport;
    check("numbers too large to save are caught in the preview", [big("3000000", "1"), big("1", "30000000"), big("2000000", "20000000")], [false, false, true]);
  });
} finally {
  const since = { gte: started };
  const products = (await prisma.product.findMany({ where: { OR: [{ category: { name: { startsWith: T } } }, { code: { startsWith: T } }] }, select: { id: true } })).map((p) => p.id);
  const customers = (await prisma.customer.findMany({ where: { name: { startsWith: T } }, select: { id: true } })).map((c) => c.id);
  const purchases = (await prisma.purchase.findMany({ where: { items: { some: { productId: { in: products } } } }, select: { id: true } })).map((p) => p.id);
  const notes = await prisma.creditNote.findMany({ where: { customerId: { in: customers } }, select: { id: true, number: true } });
  await prisma.moneyMovement.deleteMany({ where: { note: { in: notes.map((x) => `Refund on credit note #${x.number}`) }, date: since } });
  await prisma.stockMovement.deleteMany({ where: { productId: { in: products } } });
  await prisma.stockTransfer.deleteMany({ where: { username: T } });
  await prisma.creditNote.deleteMany({ where: { id: { in: notes.map((x) => x.id) } } });
  await prisma.quotation.deleteMany({ where: { customerId: { in: customers } } });
  await prisma.invoice.deleteMany({ where: { customerId: { in: customers } } });
  await prisma.purchaseOrder.deleteMany({ where: { vendorName: T } });
  await prisma.moneyMovement.deleteMany({ where: { purchaseId: { in: purchases } } });
  await prisma.purchase.deleteMany({ where: { id: { in: purchases } } });
  await prisma.product.deleteMany({ where: { id: { in: products } } });
  await prisma.productImport.deleteMany({ where: { username: T } });
  await prisma.category.deleteMany({ where: { name: { startsWith: T } } });
  await prisma.unit.deleteMany({ where: { name: { startsWith: T } } });
  await prisma.color.deleteMany({ where: { name: { startsWith: T } } });
  await prisma.location.deleteMany({ where: { name: { startsWith: T } } });
  await prisma.customer.deleteMany({ where: { id: { in: customers } } });
  await prisma.auditLog.deleteMany({ where: { username: T } });
  await prisma.user.delete({ where: { id: user.id } });
  await prisma.$disconnect();
}
console.log(failures ? `${failures} check(s) FAILED.` : "All checks passed.");
process.exit(failures ? 1 : 0);
