/**
 * The books agree with each other after every kind of entry a shop makes, and
 * after two people save at the same moment.
 *
 *   npm run verify:books-agree
 *
 * A busy few days is entered one step at a time through the real save actions.
 * After each step:
 *   - the balance sheet has nothing new it can't explain;
 *   - each customer's balance = their statement = Who owes me;
 *   - each supplier's balance = their entries = what their purchases still owe;
 *   - each product's stock ledger ends on its stock;
 *   - the stock download adds up to the stock on the balance sheet;
 *   - no payment covers more than its amount, no bill or purchase is paid past
 *     its total, and no payment is on another party's bill or purchase.
 * Then the same checks after pairs of saves at once, with what each pair must
 * leave behind worked out by hand.
 *
 * Runs the real save actions. Writes its own records and removes them at the end.
 * LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:books-agree only runs against a local database. Set TEST_DATABASE_URL to one.");
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.DIRECT_URL = url;
process.env.AUTH_SECRET ??= randomBytes(24).toString("hex");
process.env.TZ = "Asia/Karachi"; // the shop's days, as src/instrumentation.ts sets them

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
const { createCheque, setChequeStatus } = await import("../src/app/(app)/cheques/actions.js");
const { createReturn } = await import("../src/app/(app)/returns/actions.js");
const { recordMovement } = await import("../src/app/(app)/products/actions.js");
const { recordCustomerPayment, removeBillFromPayment, reverseCustomerPayment } = await import("../src/app/(app)/customers/actions.js");
const { recordSupplierPayment, removePurchaseFromSupplierPayment } = await import("../src/app/(app)/suppliers/actions.js");
const { createPurchase, voidPurchase } = await import("../src/app/(app)/purchases/actions.js");
const { createExpense, voidExpense } = await import("../src/app/(app)/expenses/actions.js");
const { adjustAccount, recordDrawing, recordTransfer } = await import("../src/app/(app)/cash-bank/actions.js");
const { saveTransfer } = await import("../src/app/(app)/transfers/actions.js");
const receivables = await import("../src/lib/receivables.js");
const { docTotal, getAging, getCustomerBalance, getCustomerBalances, paymentCounts, sumPaid } = receivables;
const { getCreditPurchases, getSupplierBalance, getSupplierBalances } = await import("../src/lib/suppliers.js");
const { buildStatement } = await import("../src/lib/statement.js");
const { buildLedgers } = await import("../src/lib/product-ledger.js");
const { getStockMap } = await import("../src/lib/stock.js");
const { getBalanceSheet } = await import("../src/lib/balance-sheet.js");
const { GET: download } = await import("../src/app/api/export/[type]/route.js");
const { dateInputValue } = await import("../src/lib/dates.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
const fd = (o: Record<string, string | number>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, String(v));
  return f;
};
type Saved = { ok: boolean; error?: string; invoiceId?: string; purchaseId?: string };
const must = (r: unknown): Saved => {
  if (!(r as Saved).ok) throw new Error(`refused: ${JSON.stringify(r)}`);
  return r as Saved;
};

// Everything here now stays; everything newer goes at the end.
// Children before the rows they point at.
const TABLES = [
  "moneyMovement", "stockMovement", "creditNote", "payment", "supplierLedgerEntry", "invoice", "purchase",
  "cheque", "stockTransfer", "expense", "product", "customer", "supplier", "location", "auditLog", "user",
] as const;
type Table = { findMany(a: object): Promise<{ id: string }[]>; deleteMany(a: object): Promise<unknown> };
const table = (t: string) => (prisma as unknown as Record<string, Table>)[t];
const had = new Map<string, Set<string>>();
for (const t of TABLES) had.set(t, new Set((await table(t).findMany({ select: { id: true } })).map((r) => r.id)));

const tag = `zz-books-${Date.now()}`;
const user = await prisma.user.create({ data: { name: tag, username: tag, passwordHash: "x", role: "OWNER" } });
signedIn.user = { id: user.id, name: user.name, username: user.username, role: "OWNER" };
const cash = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "CASH" }, orderBy: { createdAt: "asc" } });
const bank = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "BANK" }, orderBy: { createdAt: "asc" } });
const walkIn =
  (await prisma.customer.findFirst({ where: { isCashCustomer: true } })) ??
  (await prisma.customer.create({ data: { name: `${tag} cash`, isCashCustomer: true } }));
const shop = await prisma.location.findFirstOrThrow({ orderBy: { createdAt: "asc" } });
const colors = await prisma.color.findMany({ take: 2, orderBy: { name: "asc" } });

let n = 0;
const customers: string[] = [walkIn.id];
const suppliers: string[] = [];
const products: string[] = [];
const newCustomer = async (openingBalancePaisa = 0) => {
  const c = await prisma.customer.create({ data: { name: `${tag} c${++n}`, openingBalancePaisa } });
  customers.push(c.id);
  return c.id;
};
const newSupplier = async () => {
  const s = await prisma.supplier.create({ data: { name: `${tag} s${++n}` } });
  suppliers.push(s.id);
  return s.id;
};
const newProduct = async (costRs: number, withColors = false) => {
  const p = await prisma.product.create({
    data: {
      code: `${tag}-${++n}`, name: `${tag} p${n}`, latestCostPaisa: costRs * 100,
      ...(withColors ? { colors: { create: colors.map((c) => ({ colorId: c.id })) } } : {}),
    },
  });
  products.push(p.id);
  for (const c of withColors ? colors : [null])
    must(await recordMovement(fd({ productId: p.id, kind: "ADJUST", qty: 100, ...(c ? { colorId: c.id } : {}) })));
  return p.id;
};

const stockOnSheet = (b: Awaited<ReturnType<typeof getBalanceSheet>>) =>
  b.assets.filter((a) => a.label.startsWith("Stock")).reduce((s, a) => s + a.amountPaisa, 0);

// Every disagreement in the books now, in words.
async function disagreements(): Promise<string[]> {
  const out: string[] = [];
  const [sheet, balances, aging, supplierBalances, stock, ledgers, payments, bills, entries, purchases] = await Promise.all([
    getBalanceSheet(),
    getCustomerBalances(),
    getAging(),
    getSupplierBalances(),
    getStockMap(products),
    buildLedgers(products, {}),
    prisma.payment.findMany({ where: { customerId: { in: customers } }, include: { allocations: { include: { invoice: { select: { number: true, customerId: true } } } } } }),
    prisma.invoice.findMany({
      where: { customerId: { in: customers }, status: "ACTIVE" },
      include: {
        items: true,
        payments: { include: { cheque: { select: { status: true } } } },
        allocations: { include: { payment: { include: { cheque: { select: { status: true } } } } } },
      },
    }),
    prisma.supplierLedgerEntry.findMany({ where: { supplierId: { in: suppliers } }, include: { allocations: { include: { purchase: { select: { number: true, supplierId: true } } } } } }),
    prisma.purchase.findMany({ where: { supplierId: { in: suppliers } }, include: { ledgerEntries: true, supplierPaid: true } }),
  ]);

  if (sheet.unexplainedPaisa !== 0) out.push(`balance sheet can't explain ${sheet.unexplainedPaisa / 100}`);

  const owed = new Map(aging.map((a) => [a.customerId, a.total]));
  // Walk-in bills still owing stand apart on Who owes me.
  const walkInOwes = await receivables.getWalkInOutstanding?.();
  if (walkInOwes) owed.set(walkInOwes.customerId, walkInOwes.totalPaisa);
  for (const id of customers) {
    const s = await buildStatement(id, {});
    const bal = balances.get(id) ?? 0;
    const who = s!.customer.isCashCustomer ? "walk-in" : s!.customer.name.replace(tag, "").trim();
    if (s!.closing !== bal || s!.totals.outstanding !== bal) out.push(`${who}: balance ${bal / 100}, statement ${s!.closing / 100}`);
    if ((owed.get(id) ?? 0) !== Math.max(0, bal)) out.push(`${who}: balance ${bal / 100}, Who owes me ${(owed.get(id) ?? 0) / 100}`);
  }

  for (const id of suppliers) {
    const bal = await getSupplierBalance(id);
    const own = entries.filter((e) => e.supplierId === id).reduce((s, e) => s + (e.direction === "PAYMENT" ? -e.amountPaisa : e.amountPaisa), 0);
    const owing = (await getCreditPurchases(id)).reduce((s, p) => s + p.owingPaisa, 0);
    if (own !== bal || (supplierBalances.get(id) ?? 0) !== bal) out.push(`supplier: balance ${bal / 100}, entries ${own / 100}`);
    if (owing !== Math.max(0, bal)) out.push(`supplier: balance ${bal / 100}, purchases owing ${owing / 100}`);
  }

  for (const l of ledgers) {
    const held = stock.get(l.product.id) ?? 0;
    if (l.closing !== held) out.push(`${l.product.code}: stock ${held / 1000}, ledger ${l.closing / 1000}`);
  }
  const csv = await (await download(new Request("http://localhost/api/export/stock-valuation"), { params: Promise.resolve({ type: "stock-valuation" }) })).text();
  const total = Math.round(Number(csv.match(/TOTAL STOCK VALUE,(-?[\d.]+)/)?.[1]) * 100);
  if (total !== stockOnSheet(sheet)) out.push(`stock download ${total / 100}, balance sheet ${stockOnSheet(sheet) / 100}`);

  for (const p of payments) {
    const used = p.allocations.reduce((s, a) => s + a.amountPaisa, 0);
    if (used > p.amountPaisa) out.push(`a payment of ${p.amountPaisa / 100} covers bills for ${used / 100}`);
    for (const a of p.allocations) if (!p.reversedAt && a.invoice.customerId !== p.customerId) out.push(`bill #${a.invoice.number} holds another customer's payment`);
  }
  for (const b of bills) {
    const paid = sumPaid(b.payments) + b.allocations.filter((a) => paymentCounts(a.payment)).reduce((s, a) => s + a.amountPaisa, 0);
    if (paid > docTotal(b)) out.push(`bill #${b.number} of ${docTotal(b) / 100} has ${paid / 100} against it`);
  }
  for (const e of entries) {
    // (A voided cash purchase puts a minus payment here: it covers nothing.)
    const used = e.allocations.reduce((s, a) => s + a.amountPaisa, 0);
    if (used > Math.max(0, e.amountPaisa)) out.push(`a supplier payment of ${e.amountPaisa / 100} covers purchases for ${used / 100}`);
    for (const a of e.allocations) if (a.purchase.supplierId !== e.supplierId) out.push(`purchase #${a.purchase.number} holds another supplier's payment`);
  }
  for (const p of purchases) {
    const charge = p.ledgerEntries.filter((e) => e.direction === "CHARGE").reduce((s, e) => s + e.amountPaisa, 0);
    const paid = p.supplierPaid.reduce((s, a) => s + a.amountPaisa, 0);
    if (paid > Math.max(0, charge)) out.push(`purchase #${p.number} of ${charge / 100} has ${paid / 100} against it`);
  }
  return out;
}

// What was wrong before a step is not that step's doing, so only news is shown.
let known = new Set<string>();
async function agree(step: string) {
  const now = await disagreements();
  check(step, now.filter((d) => !known.has(d)), []);
  known = new Set(now);
}
async function step<T>(name: string, run: () => Promise<T>): Promise<T | undefined> {
  let result: T | undefined;
  try {
    result = must(await run()) as T;
  } catch (e) {
    check(`${name}: saves`, (e as Error).message, "saved");
  }
  await agree(name);
  return result;
}

const yes = { confirmBelowCost: true, confirmOverLimit: true, confirmShortStock: true, shortStockReason: "test", confirmOldMoney: true };
const line = (productId: string, qty: number, rateRs: number, extra: object = {}) => ({ productId, qty, rateRs, ...extra });
const sell = (customerId: string, items: object[], extra: object = {}) => createInvoice({ customerId, items, payments: [], ...yes, ...extra });
const buy = (supplierId: string, items: object[], extra: object = {}) => createPurchase({ supplierId, paidBy: "CREDIT", items, ...extra });
const pay = (customerId: string, amountRs: number, bills: Record<string, number> = {}, extra: Record<string, string> = {}) =>
  recordCustomerPayment(fd({
    customerId, amountRs, method: "CASH", confirmOverpay: "1",
    ...Object.fromEntries(Object.entries(bills).map(([id, rs]) => [`bill_${id}`, rs])), ...extra,
  }));
const paySupplier = (supplierId: string, amountRs: number, purchases: Record<string, number> = {}) =>
  recordSupplierPayment(fd({
    supplierId, amountRs, method: "CASH", confirmOverpay: "1",
    ...Object.fromEntries(Object.entries(purchases).map(([id, rs]) => [`purchase_${id}`, rs])),
  }));
const chequeId = async (number: string) => (await prisma.cheque.findFirstOrThrow({ where: { number }, orderBy: { createdAt: "desc" } })).id;
const settle = async (number: string, status: "CLEARED" | "BOUNCED") => setChequeStatus(fd({ chequeId: await chequeId(number), status, destination: "BANK" }));
const chequePay = (number: string, amountRs: number) => ({ method: "CHEQUE", amountRs, chequeNumber: number, chequeBank: "HBL", chequeDate: dateInputValue(new Date()) });
const moneyNow = async () => ((await prisma.moneyMovement.aggregate({ _sum: { amountPaisa: true } }))._sum.amountPaisa ?? 0) / 100;
const owes = async (id: string) => (await getCustomerBalance(id)) / 100;
const owedTo = async (id: string) => (await getSupplierBalance(id)) / 100;
const saves = (rs: unknown[]) => (rs as Saved[]).filter((r) => r.ok).length;
const TIMES = 4; // each pair of simultaneous saves, to catch one that only sometimes goes wrong
const now = new Date();
const today = dateInputValue(now);
const daysAgo = (d: number) => dateInputValue(new Date(now.getFullYear(), now.getMonth(), now.getDate() - d));

try {
  console.log("A busy few days, one save at a time");
  known = new Set(await disagreements());
  if (known.size) console.log(`  (already so before the test: ${[...known].join("; ")})`);
  const a = await newCustomer();
  const b = await newCustomer(123_45);
  const c = await newCustomer();
  const s = await newSupplier();
  const p = await newProduct(500);
  const q = await newProduct(333);
  const k = await newProduct(77, true);
  await agree("new customers, a supplier, products and their first stock");

  const bought = await step("a credit purchase with freight", () => buy(s, [{ productId: p, qty: 7, unitCostRs: 511 }, { productId: q, qty: 3, unitCostRs: 340 }], { freightRs: 101 }));
  await step("a cash purchase", () => buy(s, [{ productId: p, qty: 5, unitCostRs: 505 }], { paidBy: "CASH", paidFromAccountId: cash.id }));
  const wrongBuy = await step("a purchase entered by mistake", () => buy(s, [{ productId: q, qty: 9, unitCostRs: 300 }]));
  await step("that purchase voided", () => voidPurchase(fd({ purchaseId: wrongBuy!.purchaseId!, reason: "test" })));

  const bill1 = await step("a bill with a discount, a free sample and part cash", () =>
    sell(a, [line(p, 3, 700), line(p, 1, 700, { isSample: true }), line(q, 3, 433)], { discountRs: 77, payments: [{ method: "CASH", amountRs: 500 }] }));
  await step("that bill edited the same day", () =>
    editInvoice({ invoiceId: bill1!.invoiceId, customerId: a, discountRs: 50, items: [line(p, 4, 710), line(q, 3, 433)], payments: [{ method: "CASH", amountRs: 500 }], ...yes }));
  await step("an old paper bill", () => sell(b, [line(p, 2, 650)], { date: daysAgo(40), isOld: true, oldBillNo: "A1" }));
  await step("a record-only old bill", () => sell(b, [line(p, 2, 650)], { date: daysAgo(90), isOld: true, recordOnly: true, oldBillNo: "R1" }));
  await step("a bill dated last month, in a color", () => sell(b, [line(k, 5, 99, { colorId: colors[0].id })], { date: daysAgo(33) }));
  const outside = await step("an outside item paid from cash, next to a stock item", () =>
    sell(a, [{ description: `${tag} cable`, qty: 2, rateRs: 300, costRs: 200, costPaidFromId: cash.id }, line(k, 4, 120, { colorId: colors[1].id })], { discountRs: 10 }));
  const night = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 1, 30);
  await prisma.invoice.update({ where: { id: outside!.invoiceId }, data: { date: night } });
  await agree("the same bill made at 1:30 at night");
  await step("half a metre", () => sell(b, [line(q, 1, 333.33)], {}));

  await step("a bill paid by cheque", () => sell(c, [line(q, 4, 500)], { payments: [chequePay(`${tag}-1`, 2000)] }));
  await step("the cheque bounces", () => settle(`${tag}-1`, "BOUNCED"));
  await step("another bill paid by cheque", () => sell(c, [line(q, 1, 900)], { payments: [chequePay(`${tag}-2`, 900)] }));
  await step("that one clears", () => settle(`${tag}-2`, "CLEARED"));
  await step("a walk-in pays by cheque", () => sell(walkIn.id, [line(q, 2, 500)], { payments: [chequePay(`${tag}-3`, 1000)] }));
  await step("the walk-in's cheque bounces", () => settle(`${tag}-3`, "BOUNCED"));
  await step("a cheque written to someone else", () => createCheque(fd({ number: `${tag}-4`, bank: "HBL", amountRs: 150, direction: "ISSUED", partyName: "Landlord" })));
  await step("it clears", () => settle(`${tag}-4`, "CLEARED"));

  const wrong = await step("a bill entered by mistake, with an outside item", () =>
    sell(c, [line(p, 4, 600), { description: `${tag} x`, qty: 1, rateRs: 50, costRs: 20, costPaidFromId: cash.id }], { payments: [{ method: "CASH", amountRs: 400 }] }));
  await step("that bill voided", () => voidInvoice(fd({ invoiceId: wrong!.invoiceId!, reason: "test" })));
  await step("goods back from a bill, cash given back", () => createReturn({ customerId: a, invoiceId: bill1!.invoiceId, refundMethod: "CASH_REFUND", items: [line(p, 1, 710)] }));
  await step("goods back with no bill, put on the account", () =>
    createReturn({ customerId: b, refundMethod: "CREDIT_TO_ACCOUNT", confirmMoreThanSold: true, items: [line(k, 1, 99, { colorId: colors[0].id })] }));

  await step("a payment with no bill ticked", () => pay(b, 800));
  await step("a payment against a bill", () => pay(a, 300, { [outside!.invoiceId!]: 300 }, { method: "ONLINE" }));
  await step("a payment of more than is owed", () => pay(c, 9000));
  await step("a supplier payment against a purchase", () => paySupplier(s, 1000, { [bought!.purchaseId!]: 1000 }));
  await step("a supplier advance", () => paySupplier(s, 20000));

  const power = { category: "Electricity", amountRs: 250, accountId: cash.id, payMethod: "CASH" };
  await step("an expense for an earlier day", () => createExpense(fd({ ...power, date: daysAgo(20) })));
  await step("the owner's own expense", () => createExpense(fd({ ...power, category: "Water", date: today, personal: 1 })));
  await step("an expense entered by mistake", () => createExpense(fd({ ...power, amountRs: 90, date: today, note: `${tag} void` })));
  const mistake = await prisma.expense.findFirstOrThrow({ where: { note: `${tag} void` } });
  await step("that expense voided", () => voidExpense(fd({ expenseId: mistake.id, reason: "test" })));
  await step("money taken by the owner", () => recordDrawing(fd({ accountId: cash.id, amountRs: 60, note: tag })));
  await step("cash put in the bank", () => recordTransfer(fd({ fromAccountId: cash.id, toAccountId: bank.id, amountRs: 90 })));
  await step("an account balance corrected", () => adjustAccount(fd({ accountId: cash.id, amountRs: 33, note: tag })));

  await step("a sample handed out", () => recordMovement(fd({ productId: p, kind: "SAMPLE_OUT", qty: 1, reason: "test" })));
  await step("broken stock taken off", () => recordMovement(fd({ productId: p, kind: "ADJUST", qty: -2, reason: "broken" })));
  await step("stock put back by hand", () => recordMovement(fd({ productId: p, kind: "RETURN_IN", qty: 1, reason: "test" })));
  const godown = await prisma.location.create({ data: { name: `${tag} godown` } });
  await step("stock moved to the godown", () => saveTransfer({ fromLocationId: shop.id, toLocationId: godown.id, items: [{ productId: p, qty: 10 }, { productId: k, colorId: colors[0].id, qty: 3 }] }));
  await step("a bill from the godown", () => sell(a, [line(p, 2, 700)], { locationId: godown.id }));

  console.log("Two people save at the same moment");
  const two = <T,>(f: (i: number) => Promise<T>) => Promise.all([f(0), f(1)]);

  for (let i = 1; i <= TIMES; i++) {
    const x = await newCustomer();
    must(await sell(x, [line(p, 1, 5000)]));
    must(await pay(x, 1000));
    const paid = await prisma.payment.findFirstOrThrow({ where: { customerId: x } });
    const before = await moneyNow();
    const r = await two(() => reverseCustomerPayment(fd({ paymentId: paid.id, reason: "test" })));
    check(`one payment reversed twice (${i}): one save, the money goes out once`, [saves(r), (await moneyNow()) - before, await owes(x)], [1, -1000, 5000]);
  }
  await agree("the books after that");

  for (let i = 1; i <= TIMES; i++) {
    const s2 = await newSupplier();
    const ids = [must(await buy(s2, [{ productId: q, qty: 1, unitCostRs: 1000 }])).purchaseId!, must(await buy(s2, [{ productId: q, qty: 1, unitCostRs: 1000 }])).purchaseId!];
    const before = await moneyNow();
    must(await paySupplier(s2, 2000, { [ids[0]]: 1000, [ids[1]]: 1000 }));
    const links = await prisma.supplierPaymentAllocation.findMany({ where: { purchaseId: { in: ids } } });
    const r = await two((j) => removePurchaseFromSupplierPayment({ allocationId: links[j].id, mode: "REDUCE" }));
    // Whoever was refused can simply do it again; what was saved must be exact.
    check(`two purchases taken off one supplier payment (${i}): each comes off`, [await owedTo(s2), (await moneyNow()) - before], [saves(r) * 1000, saves(r) * 1000 - 2000]);
  }
  await agree("the books after that");

  for (let i = 1; i <= TIMES; i++) {
    const x = await newCustomer();
    const bills = [must(await sell(x, [line(p, 1, 1000)])).invoiceId!, must(await sell(x, [line(p, 1, 1000)])).invoiceId!];
    const before = await moneyNow();
    must(await pay(x, 2000, { [bills[0]]: 1000, [bills[1]]: 1000 }));
    const link = await prisma.paymentAllocation.findFirstOrThrow({ where: { invoiceId: bills[0] } });
    const r = await two(() => removeBillFromPayment({ allocationId: link.id, mode: "REDUCE" }));
    check(`one bill taken off a payment twice (${i}): one save, Rs 1,000 stays paid`, [saves(r), (await moneyNow()) - before, await owes(x)], [1, 1000, 1000]);
  }
  await agree("the books after that");

  for (let i = 1; i <= TIMES * 2; i++) {
    const x = await newCustomer();
    must(await sell(x, [line(p, 1, 5000)]));
    const before = await moneyNow();
    must(await pay(x, 5000, {}, { method: "CHEQUE", chequeNumber: `${tag}-r${i}`, chequeBank: "HBL", chequeDate: today }));
    const paid = await prisma.payment.findFirstOrThrow({ where: { customerId: x } });
    const clear = () => setChequeStatus(fd({ chequeId: paid.chequeId!, status: "CLEARED", destination: "BANK" }));
    const reverse = () => reverseCustomerPayment(fd({ paymentId: paid.id, reason: "test" }));
    await Promise.all(i % 2 ? [clear(), reverse()] : [reverse(), clear()]);
    // Either may win, or a refused one is done again: the reversal must leave no money behind.
    const reversed = (await prisma.payment.findUniqueOrThrow({ where: { id: paid.id } })).reversedAt !== null;
    check(`a cheque cleared while its payment is reversed (${i}): the bank and the customer match`, [(await moneyNow()) - before, await owes(x)], reversed ? [0, 5000] : [5000, 0]);
  }
  await agree("the books after that");

  {
    const x = await newCustomer();
    const y = await newCustomer();
    const id = must(await sell(x, [line(p, 1, 5000)])).invoiceId!;
    must(await pay(x, 5000, { [id]: 5000 }));
    await editInvoice({ invoiceId: id, customerId: y, items: [line(p, 1, 5000)], payments: [], ...yes });
    await agree("a paid bill moved to another customer");
    for (let i = 1; i <= TIMES; i++) {
      const bill = must(await sell(x, [line(p, 1, 5000)])).invoiceId!;
      await Promise.all([pay(x, 5000, { [bill]: 5000 }), editInvoice({ invoiceId: bill, customerId: y, items: [line(p, 1, 5000)], payments: [], ...yes })]);
    }
    await agree("a bill moved to another customer while it is being paid");
  }

  for (let i = 1; i <= TIMES; i++) {
    const x = await newCustomer();
    const id = must(await sell(x, [line(p, 1, 5000)])).invoiceId!;
    must(await sell(x, [line(p, 1, 5000)]));
    const before = await moneyNow();
    const r = await two(() => pay(x, 5000, { [id]: 5000 }));
    const linked = (await prisma.paymentAllocation.aggregate({ where: { invoiceId: id }, _sum: { amountPaisa: true } }))._sum.amountPaisa;
    check(`one bill paid twice (${i}): it takes Rs 5,000, no more`, [linked, (await moneyNow()) - before], [500_000, saves(r) * 5000]);
  }
  for (let i = 1; i <= TIMES; i++) {
    const s2 = await newSupplier();
    const id = must(await buy(s2, [{ productId: q, qty: 1, unitCostRs: 5000 }])).purchaseId!;
    const r = await two(() => paySupplier(s2, 5000, { [id]: 5000 }));
    const linked = (await prisma.supplierPaymentAllocation.aggregate({ where: { purchaseId: id }, _sum: { amountPaisa: true } }))._sum.amountPaisa;
    check(`one purchase paid twice (${i}): it takes Rs 5,000, no more`, [linked, await owedTo(s2)], [500_000, 5000 - saves(r) * 5000]);
  }
  await agree("the books after that");
} catch (e) {
  failures++;
  console.error("  FAIL  stopped:", e);
} finally {
  for (const t of TABLES) {
    const added = (await table(t).findMany({ select: { id: true } })).map((r) => r.id).filter((id) => !had.get(t)!.has(id));
    for (let i = 0; i < added.length; i += 1000) await table(t).deleteMany({ where: { id: { in: added.slice(i, i + 1000) } } });
  }
  await prisma.$disconnect();
}
console.log(failures ? `${failures} check(s) FAILED.` : "All checks passed.");
process.exit(failures ? 1 : 0);
