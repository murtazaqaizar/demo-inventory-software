/**
 * Second round on money: average cost after an older bill was edited, one cheque
 * saved by two people at once, and a purchase voided or edited in the same moment
 * as someone else's edit.
 *
 *   npm run verify:money2-fixes
 *
 * Runs the real save actions. Writes its own records and removes them at the end.
 * LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:money2-fixes only runs against a local database. Set TEST_DATABASE_URL to one.");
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
const { recordSupplierPayment } = await import("../src/app/(app)/suppliers/actions.js");
const { createInvoice, editInvoice, voidInvoice } = await import("../src/app/(app)/billing/actions.js");
const { recordCustomerPayment } = await import("../src/app/(app)/customers/actions.js");
const { createCheque } = await import("../src/app/(app)/cheques/actions.js");
const { recordMovement } = await import("../src/app/(app)/products/actions.js");
const { lockAndCheckCheque } = await import("../src/lib/customer-payments.js");
const { getSupplierBalance } = await import("../src/lib/suppliers.js");
const { getBalanceSheet } = await import("../src/lib/balance-sheet.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
type Saved = { ok: boolean; error?: string; purchaseId?: string; invoiceId?: string };
const must = (r: unknown) => {
  if (!(r as Saved).ok) throw new Error(JSON.stringify(r));
  return r as Saved;
};
const fd = (o: Record<string, string | number>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, String(v));
  return f;
};

const tag = `zz-money2-${Date.now()}`;
const started = new Date();
const oldMoney = (await prisma.moneyMovement.findMany({ select: { id: true } })).map((m) => m.id);
const owner = await prisma.user.findFirstOrThrow({ where: { role: "OWNER" } });
signedIn.user = { id: owner.id, name: owner.name, username: owner.username, role: "OWNER" };
const customer = await prisma.customer.create({ data: { name: tag } });
let n = 0;
const product = () => prisma.product.create({ data: { code: `${tag}-${++n}`, name: `${tag} item ${n}` } });
const supplier = () => prisma.supplier.create({ data: { name: `${tag} supplier ${++n}` } });
const unexplained = (await getBalanceSheet()).unexplainedPaisa;
const form = (productId: string, qty: number, unitCostRs: number, extra = {}) => ({ paidBy: "CASH", items: [{ productId, qty, unitCostRs }], ...extra });
const buy = async (p: string, qty: number, cost: number, extra = {}) => must(await createPurchase(form(p, qty, cost, extra))).purchaseId!;
const costOf = async (id: string) => (await prisma.product.findUniqueOrThrow({ where: { id } })).latestCostPaisa / 100;
const owed = async (id: string) => (await getSupplierBalance(id)) / 100;
const credit = (supplierId: string) => ({ paidBy: "CREDIT", supplierId });
const voidIt = (purchaseId: string) => voidPurchase(fd({ purchaseId, reason: "test" })) as Promise<Saved>;
const count = async (productId: string, qty: number) => must(await recordMovement(fd({ productId, kind: "ADJUST", qty })));
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  console.log("Average cost of a corrected purchase");
  {
    // 100 @ 100, 90 sold, then 10 @ 200: 20 on hand at 150. Corrected to 120 the
    // average is 110; voided it is 100. What happened to the OLD bill changes nothing.
    const bill = (productId: string, qty: number, rateRs: number) => ({ customerId: customer.id, items: [{ productId, qty, rateRs }], payments: [] });
    const between: [string, (p: string, billId: string) => Promise<unknown>, number, number][] = [
      ["nothing else done", async () => null, 110, 100],
      ["the older bill's rate edited since", async (p, invoiceId) => must(await editInvoice({ ...bill(p, 90, 510), invoiceId })), 110, 100],
      ["the older bill voided since", async (_p, invoiceId) => must(await voidInvoice(fd({ invoiceId, reason: "test" }))), 110, 100],
      ["100 added by mistake and taken out again", async (p) => { await count(p, 100); await count(p, -100); }, 110, 100],
      ["100 taken out by mistake and put back", async (p) => { await count(p, -15); await count(p, 15); }, 110, 100],
      ["5 sold since", async (p) => must(await createInvoice(bill(p, 5, 500))), 110, 100],
      ["5 lost since", async (p) => count(p, -5), 110, 100],
    ];
    for (const [what, act, edited, voided] of between) {
      for (const how of ["corrected", "voided"]) {
        const p = await product();
        await buy(p.id, 100, 100);
        const old = must(await createInvoice(bill(p.id, 90, 500))).invoiceId!;
        const id = await buy(p.id, 10, 200);
        await act(p.id, old);
        must(how === "voided" ? await voidIt(id) : await updatePurchase({ ...form(p.id, 10, 120), purchaseId: id }));
        check(`${how}, ${what}`, await costOf(p.id), how === "voided" ? voided : edited);
      }
    }
  }

  console.log("The same cheque saved by two people at once");
  {
    // Nobody can write a cheque until both saves have passed their first look.
    const together = async (...saves: (() => Promise<unknown>)[]) => {
      let running: Promise<unknown>[] = [];
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`LOCK TABLE "Cheque" IN EXCLUSIVE MODE`;
        running = saves.map((s) => s());
        await wait(700);
      }, { timeout: 20_000 });
      return (await Promise.all(running)).map((r) => (r as Saved).ok).sort();
    };
    const cheque = (number: string, extra = {}) => () => createCheque(fd({ number, bank: "UBL", amountRs: 500, direction: "RECEIVED", from: customer.id, confirmOverpay: "1", ...extra }));
    const payment = (number: string, extra = {}) => () => recordCustomerPayment(fd({ customerId: customer.id, method: "CHEQUE", amountRs: 500, chequeNumber: number, chequeBank: "UBL", confirmOverpay: "1", ...extra }));
    const saved = (number: string) => prisma.cheque.count({ where: { number: { equals: number, mode: "insensitive" }, partyName: { startsWith: tag } } });
    const no = (k: string) => `${tag}-${k}`;
    check("twice on the Cheques page", [await together(cheque(no("a")), cheque(no("a"))), await saved(no("a"))], [[false, true], 1]);
    check("once there, once as a payment, in capitals", [await together(cheque(no("b")), payment(no("b").toUpperCase())), await saved(no("b"))], [[false, true], 1]);
    check("twice as a payment", [await together(payment(no("c")), payment(no("c"))), await saved(no("c"))], [[false, true], 1]);
    const issued = { direction: "ISSUED", from: "", partyName: tag };
    check("one we gave", [await together(cheque(no("d"), issued), cheque(no("d"), issued)), await saved(no("d"))], [[false, true], 1]);
    check("two different cheques both go in", await together(cheque(no("e")), cheque(no("f"))), [true, true]);
    check("same number from two banks: both go in", await together(cheque(no("g")), cheque(no("g"), { bank: "HBL" })), [true, true]);

    // For a bill: its own cheque is not its twin, and one save can't hold a cheque twice.
    const look = async (number: string, ignore: string[] = [], times = 1) => {
      if (!lockAndCheckCheque) return "missing";
      const c = { number, bank: "UBL", amountPaisa: 50_000, direction: "RECEIVED" as const };
      return prisma.$transaction((tx) => lockAndCheckCheque(tx, Array(times).fill(c), ignore)).then(() => "fine", (e: Error) => (/already entered|entered twice/.test(e.message) ? "refused" : e.message));
    };
    const p = await product();
    await buy(p.id, 10, 100);
    const onBill = must(await createInvoice({ customerId: customer.id, items: [{ productId: p.id, qty: 1, rateRs: 500 }], payments: [{ method: "CHEQUE", amountRs: 500, chequeNumber: no("h"), chequeBank: "UBL" }] })).invoiceId!;
    check("on a bill: another save refused, the bill's own edit fine, twice in one save refused", [await look(no("h")), await look(no("h"), [onBill]), await look(no("i"), [], 2)], ["refused", "fine", "refused"]);
  }

  console.log("A purchase changed while it is being voided or edited");
  {
    // The save reads the purchase, then its lines. Here someone else's edit to
    // another supplier lands exactly between the two.
    const halfway = async (id: string, to: string, save: () => Promise<unknown>, more: (tx: Tx) => Promise<unknown> = async () => null) => {
      let running: Promise<unknown> = Promise.resolve();
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`LOCK TABLE "PurchaseItem" IN ACCESS EXCLUSIVE MODE`;
        running = save();
        await wait(700);
        const [line] = await tx.purchaseItem.findMany({ where: { purchaseId: id } });
        await tx.purchaseItem.delete({ where: { id: line.id } });
        await tx.purchaseItem.create({ data: { ...line, id: `${line.id}x` } });
        await tx.purchase.update({ where: { id }, data: { supplierId: to } });
        await tx.supplierLedgerEntry.updateMany({ where: { purchaseId: id }, data: { supplierId: to } });
        await more(tx);
      }, { timeout: 20_000 });
      return (await running) as Saved;
    };
    const p = await product(), a = await supplier(), b = await supplier();
    await buy(p.id, 50, 100);
    const one = await buy(p.id, 5, 100, credit(a.id));
    const r = await halfway(one, b.id, () => voidIt(one));
    check("voided: neither supplier is left owed or in advance", [r.ok, await owed(a.id), await owed(b.id)], [true, 0, 0]);

    const two = await buy(p.id, 5, 100, credit(a.id));
    const e = await halfway(two, b.id, () => updatePurchase({ ...form(p.id, 5, 100, credit(a.id)), purchaseId: two }), (tx) =>
      tx.supplierLedgerEntry.create({ data: { supplierId: b.id, direction: "PAYMENT", amountPaisa: 50_000, method: "CASH", allocations: { create: [{ purchaseId: two, amountPaisa: 50_000 }] } } })
    );
    check("edited back: the other supplier's payment does not stay on it", [e.ok, await owed(a.id), await owed(b.id), await prisma.supplierPaymentAllocation.count({ where: { purchaseId: two } })], [true, 500, -500, 0]);

    const s = await supplier();
    const three = await buy(p.id, 5, 100, credit(s.id));
    let running: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "Product" WHERE "id" = ${p.id} FOR UPDATE`;
      running = updatePurchase({ ...form(p.id, 5, 100, { supplierId: s.id }), purchaseId: three });
      await wait(700);
      must(await recordSupplierPayment(fd({ supplierId: s.id, amountRs: 500, [`purchase_${three}`]: 500 })));
    }, { timeout: 20_000 });
    check("paid to the supplier while being changed to cash: not paid twice unasked", [((await running) as Saved).ok, await owed(s.id)], [false, 0]);
    const asked = (await updatePurchase({ ...form(p.id, 5, 100, { supplierId: s.id }), purchaseId: three })) as Saved & { alreadyPaid?: string };
    check("saved again: asks, and goes in when confirmed", [Boolean(asked.alreadyPaid), must(await updatePurchase({ ...form(p.id, 5, 100, { supplierId: s.id }), purchaseId: three, confirmPaid: true })).ok], [true, true]);
  }
  check("the balance sheet still adds up", (await getBalanceSheet()).unexplainedPaisa, unexplained);
} catch (e) {
  failures++;
  console.error("  FAIL  stopped:", e);
} finally {
  const mine = { startsWith: tag };
  const products = (await prisma.product.findMany({ where: { code: mine }, select: { id: true } })).map((p) => p.id);
  const suppliers = (await prisma.supplier.findMany({ where: { name: mine }, select: { id: true } })).map((s) => s.id);
  const purchases = (await prisma.purchase.findMany({ where: { OR: [{ supplierId: { in: suppliers } }, { items: { some: { productId: { in: products } } } }] }, select: { id: true } })).map((p) => p.id);
  await prisma.stockMovement.deleteMany({ where: { productId: { in: products } } });
  await prisma.moneyMovement.deleteMany({ where: { id: { notIn: oldMoney } } });
  await prisma.supplierLedgerEntry.deleteMany({ where: { supplierId: { in: suppliers } } });
  await prisma.purchase.deleteMany({ where: { id: { in: purchases } } });
  await prisma.invoice.deleteMany({ where: { customerId: customer.id } });
  await prisma.payment.deleteMany({ where: { customerId: customer.id } });
  await prisma.cheque.deleteMany({ where: { partyName: mine } });
  await prisma.customerProductPrice.deleteMany({ where: { customerId: customer.id } });
  await prisma.customer.delete({ where: { id: customer.id } });
  await prisma.supplier.deleteMany({ where: { id: { in: suppliers } } });
  await prisma.product.deleteMany({ where: { id: { in: products } } });
  await prisma.auditLog.deleteMany({ where: { createdAt: { gte: started }, userId: owner.id } });
  await prisma.$disconnect();
}
console.log(failures ? `${failures} check(s) FAILED.` : "All checks passed.");
process.exit(failures ? 1 : 0);
