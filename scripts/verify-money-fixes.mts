/**
 * Customer money that went wrong in the January 2027 bug hunt can't again: a
 * payment reversed or reduced twice at once, a cheque cleared while its payment
 * is reversed, one payment settling two bills, a customer deleted while owing,
 * money put in a hidden account, and lists that disagree on who owes what.
 *
 *   npx tsx scripts/verify-money-fixes.mts
 *
 * Runs the real save actions, then a long random history (MONEY_STEPS, 150)
 * after which every view must agree. Removes what it wrote.
 * LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify-money-fixes only runs against a local database. Set TEST_DATABASE_URL to one.");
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
const B = await import("../src/app/(app)/billing/actions.js");
const C = await import("../src/app/(app)/customers/actions.js");
const Q = await import("../src/app/(app)/cheques/actions.js");
const M = await import("../src/app/(app)/cash-bank/actions.js");
const X = await import("../src/app/(app)/expenses/actions.js");
const { createReturn } = await import("../src/app/(app)/returns/actions.js");
const { recordMovement } = await import("../src/app/(app)/products/actions.js");
const R = await import("../src/lib/receivables.js");
const { buildStatement } = await import("../src/lib/statement.js");
const { getBalanceSheet } = await import("../src/lib/balance-sheet.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
/** One group of checks: one that stops does not stop the others. */
async function section(title: string, run: () => Promise<void>) {
  console.log(title);
  try {
    await run();
  } catch (e) {
    failures++;
    console.log("  FAIL  stopped:", e instanceof Error ? e.message.slice(0, 300) : e);
  }
}
type Result = { ok: boolean; error?: string; overpay?: string };
const fd = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
const must = <T extends object>(r: T): T & { invoiceId?: string } => {
  if (!(r as Result).ok) throw new Error(JSON.stringify(r));
  return r;
};
const oks = (rs: Result[]) => rs.filter((r) => r.ok).length;

const tag = `zzmoney${Date.now()}`;
const started = new Date();
const owner = await prisma.user.findFirstOrThrow({ where: { role: "OWNER" } });
signedIn.user = { id: owner.id, name: owner.name, username: owner.username, role: "OWNER" };
const idsOf = async () => ({
  moves: (await prisma.moneyMovement.findMany({ select: { id: true } })).map((r) => r.id),
  cheques: (await prisma.cheque.findMany({ select: { id: true } })).map((r) => r.id),
  expenses: (await prisma.expense.findMany({ select: { id: true } })).map((r) => r.id),
});
const before = await idsOf();
const walkIn = await prisma.customer.findFirstOrThrow({ where: { isCashCustomer: true } });
const walkInBills: string[] = [];

let n = 0;
const newCustomer = (opening = 0) => prisma.customer.create({ data: { name: `${tag} c${++n}`, openingBalancePaisa: opening * 100 } });
const item = await prisma.product.create({ data: { code: tag, name: `${tag} item`, latestCostPaisa: 500_00 } });
must(await recordMovement(fd({ productId: item.id, kind: "ADJUST", qty: "5000" })));
const input = (customerId: string, qty: number, extra: object = {}) => ({ customerId, items: [{ productId: item.id, qty, rateRs: 1000 }], payments: [], ...extra });
const bill = async (customerId: string, qty: number, extra: object = {}) => must(await B.createInvoice(input(customerId, qty, extra))).invoiceId!;
const pay = async (customerId: string, rs: number, extra: Record<string, string> = {}) => {
  must(await C.recordCustomerPayment(fd({ customerId, amountRs: String(rs), method: "CASH", confirmOverpay: "1", ...extra })));
  return prisma.payment.findFirstOrThrow({ where: { customerId }, orderBy: { date: "desc" }, include: { allocations: true, cheque: true } });
};
const owes = async (id: string) => (await R.getCustomerBalance(id)) / 100;
const aging = async (id: string) => ((await R.getAging()).find((a) => a.customerId === id)?.total ?? 0) / 100;
const moneyNow = async () => ((await prisma.moneyMovement.aggregate({ _sum: { amountPaisa: true } }))._sum.amountPaisa ?? 0) / 100;
const sheet = async () => {
  const s = await getBalanceSheet();
  return { unexplained: s.unexplainedPaisa / 100, owed: s.assets.find((a) => a.label === "Customers owe you")!.amountPaisa / 100 };
};
// Hold a row so that everyone who starts now has already read it when it is their turn to write.
async function whileHeld(table: string, id: string, start: () => Promise<Result>[], during?: () => Promise<unknown>) {
  let jobs: Promise<Result>[] = [];
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SELECT "id" FROM "${table}" WHERE "id" = '${id}' FOR UPDATE`);
      jobs = start();
      await new Promise((r) => setTimeout(r, 1000));
      if (during) await during();
    },
    { timeout: 20_000, maxWait: 20_000 }
  );
  return Promise.all(jobs);
}

try {
  await section("M1 The same payment reversed twice at once", async () => {
    const c = await newCustomer();
    await bill(c.id, 5);
    const m0 = await moneyNow();
    const p = await pay(c.id, 5000);
    const r = await whileHeld("Payment", p.id, () => [1, 2].map(() => C.reverseCustomerPayment(fd({ paymentId: p.id, reason: "x" }))));
    check("one works, the other is told", [oks(r), r.find((x) => !x.ok)?.error], [1, "This payment was already reversed."]);
    check("the money goes out once", [(await moneyNow()) - m0, await owes(c.id)], [0, 5000]);
  });

  await section("M2 Two bills taken off one payment at once", async () => {
    const c = await newCustomer();
    const [b1, b2] = [await bill(c.id, 1), await bill(c.id, 1)];
    const m0 = await moneyNow();
    const p = await pay(c.id, 3000, { [`bill_${b1}`]: "1000", [`bill_${b2}`]: "1000" });
    const r = await whileHeld("Payment", p.id, () => p.allocations.map((a) => C.removeBillFromPayment({ allocationId: a.id, mode: "REDUCE" })));
    const live = await prisma.payment.findMany({ where: { customerId: c.id, reversedAt: null }, select: { amountPaisa: true } });
    check("one works", oks(r), 1);
    check("2,000 is left, once", [live.map((x) => x.amountPaisa / 100), (await moneyNow()) - m0, await owes(c.id)], [[2000], 2000, 0]);
  });

  await section("M3 A cheque cleared while its payment is reversed", async () => {
    const c = await newCustomer();
    await bill(c.id, 5);
    const m0 = await moneyNow();
    const p = await pay(c.id, 5000, { method: "CHEQUE", chequeNumber: `${tag}m3`, chequeBank: "T" });
    const [r] = await whileHeld("Payment", p.id, () => [C.reverseCustomerPayment(fd({ paymentId: p.id, reason: "x" }))], () =>
      Q.setChequeStatus(fd({ chequeId: p.cheque!.id, status: "CLEARED" }))
    );
    check("the cheque's money is given back", [r.ok, (await moneyNow()) - m0, await owes(c.id)], [true, 0, 5000]);
  });

  await section("M4 One payment put against two bills at once", async () => {
    const c = await newCustomer();
    const [b1, b2] = [await bill(c.id, 1), await bill(c.id, 1)];
    const p = await pay(c.id, 1000);
    const r = await whileHeld("Payment", p.id, () => [b1, b2].map((invoiceId) => C.addBillToPayment({ paymentId: p.id, invoiceId, amountRs: 1000 })));
    check("one works", oks(r), 1);
    check("still owes 1,000 everywhere", [await owes(c.id), await aging(c.id)], [1000, 1000]);
  });

  await section("R19 The same payment for one bill sent twice at once", async () => {
    const c = await newCustomer();
    const b = await bill(c.id, 5);
    const send = () => C.recordCustomerPayment(fd({ customerId: c.id, amountRs: "5000", method: "CASH", confirmOverpay: "1", [`bill_${b}`]: "5000" }));
    const r = await whileHeld("Customer", c.id, () => [send(), send()]);
    const linked = await prisma.paymentAllocation.aggregate({ where: { invoiceId: b }, _sum: { amountPaisa: true } });
    check("one works, the bill is paid once", [oks(r), linked._sum.amountPaisa, await owes(c.id)], [1, 5_000_00, 0]);
  });

  await section("M5 A bill that was paid, now another customer's", async () => {
    const [c, d] = [await newCustomer(), await newCustomer()];
    const b = await bill(c.id, 1);
    const p = await pay(c.id, 1000, { [`bill_${b}`]: "1000" });
    // Written straight to the row: whatever the edit screen does, older rows look like this.
    await prisma.invoice.update({ where: { id: b }, data: { customerId: d.id } });
    check("the new customer owes it in every list", [await owes(d.id), await aging(d.id)], [1000, 1000]);
    const b2 = await bill(c.id, 1);
    check("the old one's money is free for their next bill", (await C.addBillToPayment({ paymentId: p.id, invoiceId: b2, amountRs: 1000 })).ok, true);
  });

  await section("BILL-10 A voided bill lets go of its payment", async () => {
    const c = await newCustomer();
    const b1 = await bill(c.id, 1);
    const p = await pay(c.id, 1000, { [`bill_${b1}`]: "1000" });
    must(await B.voidInvoice(fd({ invoiceId: b1, reason: "x" })));
    const b2 = await bill(c.id, 1);
    const r = await C.addBillToPayment({ paymentId: p.id, invoiceId: b2, amountRs: 1000 });
    check("the money can go against the next bill", [r.ok, await owes(c.id)], [true, 0]);
  });

  await section("M10, M11, BILL-17 Customers who still owe", async () => {
    const c = await newCustomer(70_000);
    const r = await C.deleteCustomer(fd({ customerId: c.id }));
    check("an opening balance can't be deleted away", [r.ok, r.error?.includes("70,000"), await prisma.customer.count({ where: { id: c.id } })], [false, true, 1]);
    const d = await newCustomer();
    await bill(d.id, 5);
    const hide = await C.deleteCustomer(fd({ customerId: d.id }));
    check("one who owes can't be hidden, and the amount is said", [hide.ok, hide.error?.includes("5,000")], [false, true]);
    await pay(d.id, 6000);
    const adv = await C.deleteCustomer(fd({ customerId: d.id }));
    check("one in advance neither", [adv.ok, adv.error?.includes("1,000")], [false, true]);
    await bill(d.id, 1);
    const done = await C.deleteCustomer(fd({ customerId: d.id }));
    check("a settled one is hidden", [done.ok, (await prisma.customer.findUnique({ where: { id: d.id } }))?.active], [true, false]);
    check("and it is in the log", await prisma.auditLog.count({ where: { entityId: d.id, action: "CUSTOMER_HIDE" } }), 1);
    // Hidden while owing, as older shops have them.
    await prisma.customer.update({ where: { id: c.id }, data: { active: false } });
    const unpaid = (await R.getOutstandingBills()).reduce((s, x) => s + x.totalPaisa, 0);
    check("the Customers total and Who owes me agree on hidden customers", await R.getTotalReceivable(), unpaid);
  });

  await section("M14a A customer with only a quotation", async () => {
    const c = await newCustomer();
    await prisma.quotation.create({ data: { customerId: c.id, items: { create: [{ productId: item.id, qtyMilli: 1000, ratePaisa: 1000_00 }] } } });
    const r = await C.deleteCustomer(fd({ customerId: c.id }));
    check("is hidden, not refused", [r.ok, (await prisma.customer.findUnique({ where: { id: c.id } }))?.active], [true, false]);
    const unused = await newCustomer();
    check("a never-used one is deleted", [(await C.deleteCustomer(fd({ customerId: unused.id }))).ok, await prisma.customer.count({ where: { id: unused.id } })], [true, 0]);
  });

  await section("M12, M14b A hidden account", async () => {
    must(await M.addMoneyAccount(fd({ name: `${tag} wallet`, kind: "BANK" })));
    const w = await prisma.moneyAccount.findFirstOrThrow({ where: { name: `${tag} wallet` } });
    const main = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "BANK" }, orderBy: { createdAt: "asc" } });
    const c = await newCustomer();
    const b = await bill(c.id, 1);
    const p = await pay(c.id, 2000, { method: "ONLINE", accountId: w.id, [`bill_${b}`]: "1000" });
    must(await M.recordTransfer(fd({ fromAccountId: w.id, toAccountId: main.id, amountRs: "2000" })));
    must(await M.setMoneyAccountActive(fd({ accountId: w.id, active: "false" })));
    const r = await C.removeBillFromPayment({ allocationId: p.allocations[0].id, mode: "REDUCE" });
    check("a payment that went into it can still be reduced", [r.ok, await owes(c.id)], [true, 0]);
    const tries = [
      await M.recordTransfer(fd({ fromAccountId: main.id, toAccountId: w.id, amountRs: "10" })),
      await M.recordTransfer(fd({ fromAccountId: w.id, toAccountId: main.id, amountRs: "10" })),
      await M.recordDrawing(fd({ accountId: w.id, amountRs: "10" })),
      await M.adjustAccount(fd({ accountId: w.id, amountRs: "10" })),
    ];
    check("no transfer, drawing or adjustment uses it", tries.map((t) => t.ok), [false, false, false, false]);
  });

  await section("M13 A changed opening balance", async () => {
    const c = await newCustomer(1000);
    must(await C.updateCustomer(fd({ customerId: c.id, name: c.name, openingBalanceRs: "9000" })));
    const log = await prisma.auditLog.findFirst({ where: { entityId: c.id } });
    check("the log has the old and the new figure", [log?.summary.includes("1,000"), log?.summary.includes("9,000")], [true, true]);
    must(await C.updateCustomer(fd({ customerId: c.id, name: c.name, openingBalanceRs: "9000" })));
    check("saving without a change logs nothing more", await prisma.auditLog.count({ where: { entityId: c.id } }), log ? 1 : 0);
  });

  await section("M14c Less than one paisa", async () => {
    const c = await newCustomer(10);
    const cash = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "CASH" } });
    const tiny = { amountRs: "0.001" };
    const tries = [
      await C.recordCustomerPayment(fd({ customerId: c.id, ...tiny })),
      await X.createExpense(fd({ category: "Water", ...tiny })),
      await M.recordDrawing(fd({ accountId: cash.id, ...tiny })),
      await M.adjustAccount(fd({ accountId: cash.id, ...tiny })),
      await Q.createCheque(fd({ number: `${tag}t`, bank: "T", direction: "ISSUED", ...tiny })),
    ];
    check("is not saved as zero", tries.map((t) => t.ok), [false, false, false, false, false]);
    check("one paisa is", (await C.recordCustomerPayment(fd({ customerId: c.id, amountRs: "0.01" }))).ok, true);
  });

  await section("M15 A walk-in's bounced cheque", async () => {
    const s0 = await sheet();
    const open = async () => (R as { getWalkInOutstanding?: () => Promise<Awaited<ReturnType<typeof R.getOutstandingBills>>[number] | null> }).getWalkInOutstanding?.();
    const w0 = (await open())?.totalPaisa ?? 0;
    const id = await bill(walkIn.id, 5, { payments: [{ method: "CHEQUE", amountRs: 5000, chequeNumber: `${tag}w`, chequeBank: "T", chequeDate: "2026-12-30" }] });
    walkInBills.push(id);
    const q = await prisma.cheque.findFirstOrThrow({ where: { number: `${tag}w` } });
    must(await Q.setChequeStatus(fd({ chequeId: q.id, status: "BOUNCED" })));
    const w1 = await open();
    check("the bill is listed as owed again", w1?.bills.find((b) => b.id === id)?.balancePaisa, 5_000_00);
    check("by as much as the balance sheet says", ((w1?.totalPaisa ?? 0) - w0) / 100, (await sheet()).owed - s0.owed);
  });

  await section("Cheques entered again", async () => {
    const [c, d] = [await newCustomer(5000), await newCustomer(5000)];
    const chq = { method: "CHEQUE", chequeNumber: `${tag}x`, chequeBank: "HBL" };
    const p = await pay(c.id, 5000, chq);
    const again = (extra: Record<string, string>) => C.recordCustomerPayment(fd({ customerId: d.id, amountRs: "5000", ...chq, ...extra }));
    check("the same cheque is refused", (await again({})).ok, false);
    check("also with no bank typed", (await again({ chequeBank: "" })).ok, false);
    must(await Q.setChequeStatus(fd({ chequeId: p.cheque!.id, status: "CLEARED" })));
    must(await C.reverseCustomerPayment(fd({ paymentId: p.id, reason: "wrong customer" })));
    check("after the wrong payment is reversed, it can go on the right customer", (await again({})).ok, true);
  });

  await section("Names with % or _ in them", async () => {
    must(await M.addMoneyAccount(fd({ name: `${tag} a1`, kind: "BANK" })));
    check("an account called a_ is not a1", (await M.addMoneyAccount(fd({ name: `${tag} a_`, kind: "BANK" }))).ok, true);
    check("the same name in capitals is refused", (await M.addMoneyAccount(fd({ name: `${tag} A1`.toUpperCase(), kind: "BANK" }))).ok, false);
    const head = tag.slice(-10);
    must(await X.addExpenseHead(fd({ name: `${head} 5x` })));
    check("nor a head called 5%", (await X.addExpenseHead(fd({ name: `${head} 5%` }))).ok, true);
  });

  await section("An expense voided by three people at once", async () => {
    must(await X.createExpense(fd({ category: "Water", amountRs: "100", note: tag })));
    const e = await prisma.expense.findFirstOrThrow({ where: { note: tag } });
    const m0 = await moneyNow();
    const r = await whileHeld("Expense", e.id, () => [1, 2, 3].map(() => X.voidExpense(fd({ expenseId: e.id, reason: "x" }))));
    check("one works and the others are told why", [oks(r), r.filter((x) => x.error === "Already voided").length, (await moneyNow()) - m0], [1, 2, 100]);
  });

  await section("R16 Cheque totals", async () => {
    const { chequeTotals } = await import("../src/lib/cheque-totals.js");
    const q = (direction: "RECEIVED" | "ISSUED", status: "PENDING" | "CLEARED" | "BOUNCED", amountPaisa: number) => ({ direction, status, amountPaisa });
    check(
      "in and out apart, bounced left out",
      chequeTotals([q("RECEIVED", "PENDING", 100), q("RECEIVED", "CLEARED", 50), q("ISSUED", "CLEARED", 30), q("RECEIVED", "BOUNCED", 900)]),
      { inPaisa: 150, outPaisa: 30, bouncedCount: 1, bouncedPaisa: 900 }
    );
  });

  await section("R20 The age of a bill", async () => {
    const c = await newCustomer();
    const id = await bill(c.id, 1);
    const age = async (made: string, now: string) => {
      await prisma.invoice.update({ where: { id }, data: { date: new Date(made) } });
      return (await R.getOutstandingBills(new Date(now))).find((x) => x.customerId === c.id)?.bills[0].days;
    };
    check("a bill of 11 PM is a day old at 1 AM", await age("2026-11-10T23:00:00+05:00", "2026-11-11T01:00:00+05:00"), 1);
    check("a bill dated to a day, next day at 1 AM", await age("2026-11-10T00:00:00Z", "2026-11-11T01:00:00+05:00"), 1);
    check("and the same at 6 AM", await age("2026-11-10T00:00:00Z", "2026-11-11T06:00:00+05:00"), 1);
    check("the same day is 0", await age("2026-11-10T00:30:00+05:00", "2026-11-10T23:30:00+05:00"), 0);
  });

  // --- A long random history: every view must agree after each step ---------
  const steps = Number(process.env.MONEY_STEPS ?? 150);
  await section(`${steps} random bills, payments, cheques, returns, voids and reversals`, async () => {
    let seed = Number(process.env.MONEY_SEED ?? 7);
    const rnd = (k: number) => Math.floor((((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 1e6) % k);
    const pick = <T,>(a: T[]) => a[rnd(a.length)];
    const people = [await newCustomer(), await newCustomer(3000), await newCustomer(500)];
    const unexplained = (await sheet()).unexplained;
    const bad: unknown[] = [];
    const answers = { saved: 0, refused: 0 };
    for (let i = 0; i < steps && bad.length < 3; i++) {
      const c = pick(people);
      const kind = rnd(10);
      const bills = await prisma.invoice.findMany({ where: { customerId: c.id, status: "ACTIVE" }, orderBy: { number: "asc" } });
      const paid = await prisma.payment.findMany({ where: { customerId: c.id }, include: { allocations: true }, orderBy: { date: "asc" } });
      const method = pick(["CASH", "ONLINE", "CHEQUE"]);
      const chq = { chequeNumber: `${tag}n${i}`, chequeBank: "b" };
      const sure = { confirmShortStock: true, shortStockReason: "x" };
      let r: Result | null = null;
      if (kind < 3) r = await B.createInvoice(input(c.id, 1 + rnd(3), { ...sure, payments: rnd(2) ? [{ method, amountRs: 300.35 + rnd(500), ...chq, chequeDate: "2026-12-30" }] : [], discountRs: rnd(2) ? 33.33 : 0 }));
      else if (kind < 5) {
        const b = bills.length && rnd(2) ? pick(bills) : null;
        r = await C.recordCustomerPayment(fd({ customerId: c.id, amountRs: String(200.55 + rnd(2500)), method, confirmOverpay: "1", ...(method === "CHEQUE" ? chq : {}), ...(b ? { [`bill_${b.id}`]: "200.55" } : {}) }));
      } else if (kind === 5 && paid.length) r = await C.reverseCustomerPayment(fd({ paymentId: pick(paid).id, reason: "x" }));
      else if (kind === 6 && paid.length) {
        const a = pick(paid).allocations[0];
        if (a) r = await C.removeBillFromPayment({ allocationId: a.id, mode: pick(["ADVANCE", "REDUCE"]) });
      } else if (kind === 7 && bills.length && paid.length) r = await C.addBillToPayment({ paymentId: pick(paid).id, invoiceId: pick(bills).id, amountRs: 50 + rnd(300) });
      else if (kind === 8) {
        const q = await prisma.cheque.findMany({ where: { status: "PENDING", partyName: { startsWith: tag } }, orderBy: { createdAt: "asc" } });
        if (q.length) r = await Q.setChequeStatus(fd({ chequeId: pick(q).id, status: pick(["CLEARED", "BOUNCED"]), destination: pick(["CASH", "BANK"]) }));
      } else if (kind === 9 && bills.length) {
        const b = pick(bills);
        const way = rnd(4);
        if (way < 2) r = await B.voidInvoice(fd({ invoiceId: b.id, reason: "x" }));
        else if (way === 2) r = await createReturn({ customerId: c.id, refundMethod: pick(["CREDIT_TO_ACCOUNT", "CASH_REFUND"]), invoiceId: b.id, items: [{ productId: item.id, qty: 1, rateRs: 900 }] });
        // Sometimes the bill moves to another of the three.
        else r = await B.editInvoice({ ...input(rnd(2) ? c.id : pick(people).id, 1, sure), invoiceId: b.id });
      }
      if (r) answers[r.ok ? "saved" : "refused"]++;
      for (const who of people) {
        const bal = await owes(who.id);
        const age = await aging(who.id);
        const st = (await buildStatement(who.id))!;
        const onBills = st.bills.reduce((s, b) => s + b.owing, 0) / 100;
        if (Math.max(0, bal) !== age || st.closing / 100 !== bal || st.totals.outstanding / 100 !== bal || onBills > age + 0.001 || st.bills.some((b) => b.owing < 0))
          bad.push({ step: i, kind, bal, age, closing: st.closing / 100, onBills });
      }
      const now = (await sheet()).unexplained;
      if (Math.abs(now - unexplained) > 0.001) bad.push({ step: i, kind, unexplained: now - unexplained });
    }
    console.log(`        ${answers.saved} saved, ${answers.refused} refused`);
    check("balance, statement, Who owes me and balance sheet always agree", bad, []);
  });
} finally {
  const now = await idsOf();
  const fresh = (a: string[], b: string[]) => {
    const old = new Set(b);
    return a.filter((id) => !old.has(id));
  };
  const parties = (await prisma.customer.findMany({ where: { name: { startsWith: tag } }, select: { id: true } })).map((c) => c.id);
  const bills = { OR: [{ customerId: { in: parties } }, { id: { in: walkInBills } }] };
  await prisma.moneyMovement.deleteMany({ where: { id: { in: fresh(now.moves, before.moves) } } });
  await prisma.expense.deleteMany({ where: { id: { in: fresh(now.expenses, before.expenses) } } });
  await prisma.stockMovement.deleteMany({ where: { productId: item.id } });
  await prisma.creditNote.deleteMany({ where: { customerId: { in: parties } } });
  await prisma.quotation.deleteMany({ where: { customerId: { in: parties } } });
  await prisma.paymentAllocation.deleteMany({ where: { payment: { customerId: { in: parties } } } });
  await prisma.invoice.deleteMany({ where: bills });
  await prisma.payment.deleteMany({ where: { customerId: { in: parties } } });
  await prisma.cheque.deleteMany({ where: { id: { in: fresh(now.cheques, before.cheques) } } });
  await prisma.customerProductPrice.deleteMany({ where: { productId: item.id } });
  await prisma.customer.deleteMany({ where: { id: { in: parties } } });
  await prisma.product.delete({ where: { id: item.id } });
  await prisma.moneyAccount.deleteMany({ where: { name: { startsWith: tag, mode: "insensitive" } } });
  await prisma.expenseHead.deleteMany({ where: { name: { startsWith: tag.slice(-10) } } });
  await prisma.auditLog.deleteMany({ where: { createdAt: { gte: started }, userId: owner.id } });
  await prisma.$disconnect();
}
console.log(failures ? `${failures} check(s) FAILED.` : "All checks passed.");
process.exit(failures ? 1 : 0);
