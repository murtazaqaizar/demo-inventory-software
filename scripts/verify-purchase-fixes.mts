/**
 * Purchases, purchase orders and supplier payments stay right when they are
 * corrected: after part of the goods is sold, by two people at once, in closed
 * books, or moved to another supplier.
 *
 *   npm run verify:purchase-fixes
 *
 * Runs the real save actions. Writes its own records and removes them at the end.
 * LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:purchase-fixes only runs against a local database. Set TEST_DATABASE_URL to one.");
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
const { createPurchase, updatePurchase, voidPurchase } = await import("../src/app/(app)/purchases/actions.js");
const { recordSupplierPayment, removePurchaseFromSupplierPayment, deleteSupplier } = await import("../src/app/(app)/suppliers/actions.js");
const { savePurchaseOrder, setPurchaseOrderStatus } = await import("../src/app/(app)/purchase-orders/actions.js");
const { createInvoice } = await import("../src/app/(app)/billing/actions.js");
const { recordCustomerPayment } = await import("../src/app/(app)/customers/actions.js");
const { getSupplierBalance, getCreditPurchases } = await import("../src/lib/suppliers.js");
const { getBalanceSheet } = await import("../src/lib/balance-sheet.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
type Saved = { ok: boolean; error?: string; message?: string; purchaseId?: string; alreadyPaid?: string };
const must = (r: unknown) => {
  if (!(r as Saved).ok) throw new Error(JSON.stringify(r));
  return r as Saved;
};
const fd = (o: Record<string, string | number>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, String(v));
  return f;
};

const tag = `zz-pfix-${Date.now()}`;
const started = new Date();
const oldMoney = (await prisma.moneyMovement.findMany({ select: { id: true } })).map((m) => m.id);
const settings = await prisma.businessSettings.findUnique({ where: { id: "default" } });
const owner = await prisma.user.findFirstOrThrow({ where: { role: "OWNER" } });
signedIn.user = { id: owner.id, name: owner.name, username: owner.username, role: "OWNER" };
const customer = await prisma.customer.create({ data: { name: tag } });
let n = 0;
const product = () => prisma.product.create({ data: { code: `${tag}-${++n}`, name: `${tag} item ${n}` } });
const supplier = () => prisma.supplier.create({ data: { name: `${tag} supplier ${++n}` } });
type Extra = Record<string, unknown>;
const form = (productId: string, qty: number, unitCostRs: number, extra: Extra = {}) => ({ paidBy: "CASH", items: [{ productId, qty, unitCostRs }], ...extra });
const buy = async (p: string, qty: number, cost: number, extra: Extra = {}) => must(await createPurchase(form(p, qty, cost, extra))).purchaseId!;
const edit = (purchaseId: string, p: string, qty: number, cost: number, extra: Extra = {}) =>
  updatePurchase({ ...form(p, qty, cost, extra), purchaseId }) as Promise<Saved>;
const voidIt = (purchaseId: string) => voidPurchase(fd({ purchaseId, reason: "test" })) as Promise<Saved>;
const sell = async (productId: string, qty: number) => must(await createInvoice({ customerId: customer.id, items: [{ productId, qty, rateRs: 5000 }], payments: [] }));
const credit = (supplierId: string) => ({ paidBy: "CREDIT", supplierId });
const pay = (supplierId: string, amountRs: number, links: Record<string, number> = {}) =>
  recordSupplierPayment(fd({ supplierId, amountRs, confirmOverpay: "1", ...Object.fromEntries(Object.entries(links).map(([id, rs]) => [`purchase_${id}`, rs])) })) as Promise<Saved>;
const costOf = async (id: string) => (await prisma.product.findUniqueOrThrow({ where: { id } })).latestCostPaisa / 100;
const stock = async (productId: string) => ((await prisma.stockMovement.aggregate({ where: { productId }, _sum: { qtyMilli: true } }))._sum.qtyMilli ?? 0) / 1000;
const owed = async (id: string) => (await getSupplierBalance(id)) / 100;
const money = async () => ((await prisma.moneyMovement.aggregate({ _sum: { amountPaisa: true } }))._sum.amountPaisa ?? 0) / 100;
const paymentOf = (supplierId: string) =>
  prisma.supplierLedgerEntry.findFirstOrThrow({ where: { supplierId, direction: "PAYMENT" }, include: { allocations: true } });

// Two saves overlapping in a known order: something holds the row they both
// need, they line up behind it, then it lets go.
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
async function atOnce<T>(hold: (tx: Tx) => Promise<unknown>, ...saves: (() => Promise<T>)[]): Promise<T[]> {
  const running: Promise<T>[] = [];
  await prisma.$transaction(
    async (tx) => {
      await hold(tx);
      for (const save of saves) {
        running.push(save());
        await new Promise((r) => setTimeout(r, 500));
      }
    },
    { timeout: 20_000 }
  );
  return Promise.all(running);
}
const holdProduct = (id: string) => (tx: Tx) => tx.$queryRaw`SELECT 1 FROM "Product" WHERE "id" = ${id} FOR UPDATE`;
const holdOrder = (id: string) => (tx: Tx) => tx.$queryRaw`SELECT 1 FROM "PurchaseOrder" WHERE "id" = ${id} FOR NO KEY UPDATE`;
const oks = (rs: { ok: boolean }[]) => rs.map((r) => r.ok);

try {
  console.log("Average cost when a purchase is corrected after selling");
  // 10 @ 100 and then 10 @ 200 average 150.
  const mixed = async (sold: number) => {
    const p = await product();
    await buy(p.id, 10, 100);
    const id = await buy(p.id, 10, 200);
    if (sold) await sell(p.id, sold);
    return { p, id };
  };
  for (const sold of [0, 5, 9, 10, 20]) {
    const { p, id } = await mixed(sold);
    const before = (await getBalanceSheet()).totalEquityPaisa;
    must(await edit(id, p.id, 10, 200, { notes: "bilty 12" }));
    check(`${sold} sold, only the note changed: cost and equity stay`, [await costOf(p.id), (await getBalanceSheet()).totalEquityPaisa - before], [150, 0]);
  }
  for (const sold of [0, 5, 19]) {
    const { p, id } = await mixed(sold);
    must(await edit(id, p.id, 10, 250));
    check(`${sold} sold, 200 corrected to 250: costs 175`, await costOf(p.id), 175);
  }
  {
    const { p, id } = await mixed(5);
    must(await edit(id, p.id, 30, 200));
    check("quantity corrected from 10 to 30: costs 175", [await costOf(p.id), await stock(p.id)], [175, 35]);
  }
  {
    const p = await product();
    const id = await buy(p.id, 10, 1000);
    await sell(p.id, 5);
    must(await edit(id, p.id, 20, 100));
    check("1000 typed for 100, some sold, more pieces too: costs 100", [await costOf(p.id), await stock(p.id)], [100, 15]);
  }
  for (const sold of [0, 5, 8, 9]) {
    const { p, id } = await mixed(sold);
    must(await voidIt(id));
    check(`${sold} sold, the 200 purchase voided: what is left cost 100`, [await costOf(p.id), await stock(p.id)], [100, 10 - sold]);
  }
  {
    const { p, id } = await mixed(10);
    must(await createInvoice({ customerId: customer.id, items: [{ productId: p.id, qty: 5, rateRs: 5000 }], payments: [] }));
    check("voiding goods already sold is still refused", [(await voidIt(id)).ok, await costOf(p.id)], [false, 150]);
  }
  {
    const p = await product();
    const first = await buy(p.id, 10, 100);
    await sell(p.id, 9);
    await buy(p.id, 10, 300);
    must(await voidIt(first));
    const c = await costOf(p.id);
    check("a later purchase in between: the cost stays within what the goods cost", c >= 280 && c <= 300, true);
  }
  {
    const a = await product(), b = await product(), c = await product();
    await buy(a.id, 10, 100);
    await buy(b.id, 10, 50);
    const two = (x: string, xRs: number, y: string, yRs: number) => ({ paidBy: "CASH", items: [{ productId: x, qty: 10, unitCostRs: xRs }, { productId: y, qty: 10, unitCostRs: yRs }] });
    const id = must(await createPurchase(two(a.id, 200, b.id, 150))).purchaseId!;
    await sell(a.id, 15);
    must(await updatePurchase({ ...two(a.id, 200, c.id, 70), purchaseId: id }));
    check("one product swapped for another: each keeps its own cost", [await costOf(a.id), await costOf(b.id), await costOf(c.id)], [150, 50, 70]);
    must(await edit(id, a.id, 10, 200, { noStock: true }).then((r) => (r.ok ? { ok: false } : { ok: true })));
    check("taking sold goods out of stock is refused and changes nothing", [await costOf(a.id), await costOf(c.id), await stock(c.id)], [150, 70, 10]);
  }
  {
    const p = await product();
    await buy(p.id, 10, 100);
    const id = await buy(p.id, 10, 500, { noStock: true });
    check("an outside-sale purchase leaves the cost alone", await costOf(p.id), 100);
    must(await edit(id, p.id, 10, 200));
    check("  put into stock, it joins the average", [await costOf(p.id), await stock(p.id)], [150, 20]);
    must(await edit(id, p.id, 10, 200, { noStock: true }));
    check("  taken out again, it leaves it", [await costOf(p.id), await stock(p.id)], [100, 10]);
    must(await voidIt(id));
    check("  and voiding it changes nothing", [await costOf(p.id), await stock(p.id)], [100, 10]);
  }
  {
    const p = await product();
    await prisma.stockMovement.create({ data: { productId: p.id, type: "ADJUST", qtyMilli: -5000, reason: tag } });
    const id = await buy(p.id, 10, 100);
    check("bought while oversold: this purchase's cost", await costOf(p.id), 100);
    must(await edit(id, p.id, 10, 120));
    check("  and corrected: the corrected cost", await costOf(p.id), 120);
  }

  console.log("Two people on one purchase");
  {
    const s = await supplier(), p = await product();
    await buy(p.id, 100, 100);
    const id = await buy(p.id, 10, 100, credit(s.id));
    const r = await atOnce(holdProduct(p.id), () => edit(id, p.id, 50, 100, credit(s.id)), () => voidIt(id));
    check("edited and voided at once: the void waits", [oks(r), await stock(p.id), await owed(s.id)], [[true, false], 150, 5000]);
    await voidIt(id);
    check("  voided again after a refresh, all of it goes", [await stock(p.id), await owed(s.id)], [100, 0]);
  }

  console.log("Supplier payments");
  {
    const s = await supplier(), p = await product();
    const a = await buy(p.id, 10, 100, credit(s.id));
    const b = await buy(p.id, 10, 50, credit(s.id));
    const before = await money();
    must(await pay(s.id, 1500, { [a]: 1000, [b]: 500 }));
    const e = await paymentOf(s.id);
    const r = await atOnce(
      (tx) => tx.$queryRaw`SELECT 1 FROM "SupplierLedgerEntry" WHERE "id" = ${e.id} FOR UPDATE`,
      ...e.allocations.map((x) => () => removePurchaseFromSupplierPayment({ allocationId: x.id, mode: "REDUCE" }))
    );
    check("two purchases taken off at once: both come off", [oks(r), await owed(s.id), (await money()) - before], [[true, true], 1500, 0]);
  }
  {
    const s = await supplier(), p = await product();
    const a = await buy(p.id, 50, 100, credit(s.id));
    const before = await money();
    const r = await atOnce((tx) => tx.$queryRaw`SELECT 1 FROM "Supplier" WHERE "id" = ${s.id} FOR UPDATE`, () => pay(s.id, 5000, { [a]: 5000 }), () => pay(s.id, 5000, { [a]: 5000 }));
    check("the same payment saved twice at once: one goes through", [oks(r).filter(Boolean).length, await owed(s.id), (await money()) - before], [1, 0, -5000]);
    check("  and the other says to refresh", r.find((x) => !x.ok)?.error?.includes("Refresh the page") ?? false, true);
  }
  {
    const s = await supplier(), p = await product();
    const a = await buy(p.id, 10, 100, credit(s.id));
    const b = await buy(p.id, 10, 100, credit(s.id));
    const both = { [a]: 500, [b]: 500 }, flipped = { [b]: 500, [a]: 500 };
    const r = await Promise.all([pay(s.id, 1000, both), pay(s.id, 1000, flipped), edit(a, p.id, 10, 100, credit(s.id)), edit(b, p.id, 10, 100, credit(s.id))]);
    check("payments and edits crossing each other all finish", [oks(r), await owed(s.id)], [[true, true, true, true], 0]);
  }
  {
    const s = await supplier(), p = await product();
    const a = await buy(p.id, 10, 100, credit(s.id));
    must(await pay(s.id, 1000, { [a]: 1000 }));
    const e = await paymentOf(s.id);
    const old = new Date(Date.now() - 40 * 86_400_000);
    await prisma.supplierLedgerEntry.updateMany({ where: { supplierId: s.id }, data: { date: old } });
    await prisma.moneyMovement.updateMany({ where: { supplierEntryId: e.id }, data: { date: old } });
    const through = new Date(Date.now() - 20 * 86_400_000);
    await prisma.businessSettings.upsert({ where: { id: "default" }, create: { id: "default", booksClosedThrough: through }, update: { booksClosedThrough: through } });
    const before = await money();
    const remove = (mode: string) => removePurchaseFromSupplierPayment({ allocationId: e.allocations[0].id, mode });
    check("in closed books a payment can't be reduced", [(await remove("REDUCE")).ok, (await money()) - before], [false, 0]);
    check("  but the purchase can come off it, the money kept", [(await remove("ADVANCE")).ok, (await money()) - before], [true, 0]);
    await prisma.businessSettings.update({ where: { id: "default" }, data: { booksClosedThrough: settings?.booksClosedThrough ?? null } });
  }
  {
    const s = await supplier(), s2 = await supplier(), p = await product();
    const a = await buy(p.id, 10, 100, credit(s.id));
    must(await pay(s.id, 1000, { [a]: 1000 }));
    must(await edit(a, p.id, 10, 100, { ...credit(s.id), notes: "same supplier" }));
    check("edited, same supplier: the payment stays on it", (await paymentOf(s.id)).allocations.length, 1);
    must(await edit(a, p.id, 10, 100, credit(s2.id)));
    check("moved to another supplier: owing there, an advance here", [(await getCreditPurchases(s2.id)).map((x) => x.owingPaisa), await owed(s.id)], [[100_000], -1000]);
    check("  and the new supplier can be paid for it", [(await pay(s2.id, 1000, { [a]: 1000 })).ok, await owed(s2.id)], [true, 0]);
  }
  {
    // Left by older versions: a payment to one supplier on a purchase now with another.
    const s = await supplier(), s2 = await supplier(), p = await product();
    const a = await buy(p.id, 10, 100, credit(s2.id));
    must(await pay(s.id, 1000));
    await prisma.supplierPaymentAllocation.create({ data: { entryId: (await paymentOf(s.id)).id, purchaseId: a, amountPaisa: 100_000 } });
    check("an old mix-up already in the records can be paid too", (await pay(s2.id, 1000, { [a]: 1000 })).ok, true);
  }
  {
    const s = await supplier(), p = await product();
    const a = await buy(p.id, 10, 100, credit(s.id));
    must(await pay(s.id, 400));
    const before = await money();
    const asked = await edit(a, p.id, 10, 100, { supplierId: s.id });
    check("already part paid, switched to cash: it asks first", [asked.ok, asked.alreadyPaid?.includes("400"), (await money()) - before], [false, true, 0]);
    check("  confirmed, it saves", [(await edit(a, p.id, 10, 100, { supplierId: s.id, confirmPaid: true })).ok, (await money()) - before, await owed(s.id)], [true, -1000, -400]);
    const b = await buy(p.id, 10, 100, credit((await supplier()).id));
    check("nothing paid yet: no question", (await edit(b, p.id, 10, 100)).ok, true);
  }
  {
    const s = await supplier(), p = await product();
    await buy(p.id, 10, 100, credit(s.id));
    const hide = () => deleteSupplier(fd({ supplierId: s.id }));
    const active = async () => (await prisma.supplier.findUniqueOrThrow({ where: { id: s.id } })).active;
    check("a supplier you still owe can't be hidden", [(await hide()).ok, await active()], [false, true]);
    must(await pay(s.id, 1200));
    check("one only holding your advance can", [(await hide()).ok, await active()], [true, false]);
  }

  console.log("Purchase orders");
  {
    const p = await product();
    const order = async () => {
      const r = await savePurchaseOrder({ vendorName: tag, lines: [{ description: "x", unit: "pcs", qty: 5, rateRs: 10, productId: p.id }] });
      if (!r.ok) throw new Error(r.error);
      return r.id;
    };
    const receive = (id: string) => () => createPurchase(form(p.id, 5, 10, { purchaseOrderId: id })) as Promise<Saved>;
    const read = async (id: string) => {
      const po = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { items: true } });
      return [po.status, po.vendorName, po.items.map((i) => i.qtyMilli)];
    };
    const one = await order();
    const twice = await atOnce(holdOrder(one), receive(one), receive(one));
    check("received twice at once: once, and the other is told", [oks(twice), /^PO-\d+ .*received/.test(twice[1].error ?? ""), await stock(p.id)], [[true, false], true, 5]);
    const two = await order();
    const c = await atOnce<{ ok: boolean }>(holdOrder(two), receive(two), () => setPurchaseOrderStatus(two, "CANCELLED"));
    check("cancelled while being received: stays received", [oks(c), await read(two)], [[true, false], ["RECEIVED", tag, [5000]]]);
    const three = await order();
    const d = await atOnce<{ ok: boolean }>(holdOrder(three), receive(three), () => savePurchaseOrder({ id: three, vendorName: `${tag} 2`, lines: [{ description: "y", qty: 99, rateRs: 1 }] }));
    check("edited while being received: stays as received", [oks(d), await read(three)], [[true, false], ["RECEIVED", tag, [5000]]]);
  }

  console.log("An amount past Rs 21,474,836");
  {
    const p = await product(), s = await supplier();
    const clear = (r: { ok: boolean; error?: string }) => [r.ok, Boolean(r.error?.includes("too large"))];
    const big = 25_000_000;
    check("on a cash purchase", clear(await createPurchase(form(p.id, 1000, 25_000))), [false, true]);
    check("on a credit purchase", clear(await createPurchase(form(p.id, 1000, 25_000, credit(s.id)))), [false, true]);
    check("as a unit cost", clear(await createPurchase(form(p.id, 1, big, credit(s.id)))), [false, true]);
    check("as a quantity", clear(await createPurchase(form(p.id, 3_000_000, 1))), [false, true]);
    check("on a supplier payment", clear(await pay(s.id, big)), [false, true]);
    const bill = { customerId: customer.id, items: [{ description: tag, qty: 1, rateRs: big, costRs: 1 }], payments: [] };
    check("on a bill", clear((await createInvoice(bill)) as Saved), [false, true]);
    check("on a customer payment", clear((await recordCustomerPayment(fd({ customerId: customer.id, amountRs: big, method: "CASH", confirmOverpay: "1" }))) as Saved), [false, true]);
    check("nothing was saved", [await stock(p.id), await owed(s.id)], [0, 0]);
  }
  check("the balance sheet still adds up", (await getBalanceSheet()).unexplainedPaisa, 0);
} catch (e) {
  failures++;
  console.error("  FAIL  stopped:", e);
} finally {
  await prisma.businessSettings.updateMany({ where: { id: "default" }, data: { booksClosedThrough: settings?.booksClosedThrough ?? null } });
  const mine = { startsWith: tag };
  const products = (await prisma.product.findMany({ where: { code: mine }, select: { id: true } })).map((p) => p.id);
  const suppliers = (await prisma.supplier.findMany({ where: { name: mine }, select: { id: true } })).map((s) => s.id);
  const purchases = (await prisma.purchase.findMany({ where: { OR: [{ supplierId: { in: suppliers } }, { items: { some: { productId: { in: products } } } }] }, select: { id: true } })).map((p) => p.id);
  await prisma.stockMovement.deleteMany({ where: { productId: { in: products } } });
  await prisma.purchaseOrder.deleteMany({ where: { vendorName: mine } });
  await prisma.moneyMovement.deleteMany({ where: { id: { notIn: oldMoney } } });
  await prisma.supplierLedgerEntry.deleteMany({ where: { supplierId: { in: suppliers } } });
  await prisma.purchase.deleteMany({ where: { id: { in: purchases } } });
  await prisma.invoice.deleteMany({ where: { customerId: customer.id } });
  await prisma.payment.deleteMany({ where: { customerId: customer.id } });
  await prisma.customerProductPrice.deleteMany({ where: { customerId: customer.id } });
  await prisma.customer.delete({ where: { id: customer.id } });
  await prisma.supplier.deleteMany({ where: { id: { in: suppliers } } });
  await prisma.product.deleteMany({ where: { id: { in: products } } });
  await prisma.auditLog.deleteMany({ where: { createdAt: { gte: started }, userId: owner.id } });
  await prisma.$disconnect();
}
console.log(failures ? `${failures} check(s) FAILED.` : "All checks passed.");
process.exit(failures ? 1 : 0);
