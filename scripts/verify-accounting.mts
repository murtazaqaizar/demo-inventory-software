/**
 * Accounting controls (Project/ACCOUNTING-PRINCIPLES.md, findings R1-R9):
 * reversed payments are kept, voids date their reversal by the rule, closed
 * books refuse writes, bills lock after their day, Cash Sale must be paid in
 * full, selling past stock is owner-only with a reason, and editing a bill with
 * unchanged payments leaves the cash book alone.
 *
 *   npm run verify:accounting
 *
 * Runs the shipped code inside one transaction that is always rolled back, the
 * same way verify:void-ledger does. Point TEST_DATABASE_URL at a local copy —
 * never at a live database.
 */
import "dotenv/config";
import { PrismaClient, type Prisma } from "../src/generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const isLocal = ["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname);
if (!isLocal) {
  console.error("verify:accounting only runs against a local database. Set TEST_DATABASE_URL to one.");
  process.exit(1);
}
process.env.DATABASE_URL = url;

const base = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
type Tx = Prisma.TransactionClient;
let current: Tx | null = null;
(globalThis as unknown as { prisma: unknown }).prisma = new Proxy(base, {
  get: (target, prop) => {
    const src = (current ?? target) as unknown as Record<PropertyKey, unknown>;
    const v = src[prop];
    return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(src) : v;
  },
});

const { writeSaleStock, writeInvoicePayments, voidInvoiceTx } = await import("../src/lib/billing-effects.js");
const { getCustomerBalance } = await import("../src/lib/receivables.js");
const { recordCustomerPaymentTx, reverseCustomerPaymentTx } = await import("../src/lib/customer-payments.js");
const { buildStatement } = await import("../src/lib/statement.js");
const { closedPeriodError } = await import("../src/lib/period.js");
const { cashSaleError, editLockError, sameMoney, shortStockError } = await import("../src/lib/bill-rules.js");

const RS = 100;
let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
const heading = (t: string) => console.log(`\n${t}`);
class Rollback extends Error {}

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);

try {
  await base.$transaction(
    async (tx) => {
      current = tx;
      const product = await tx.product.create({ data: { code: "VA-P", name: "verify-acc product", latestCostPaisa: 500 * RS } });
      await tx.stockMovement.create({ data: { productId: product.id, type: "ADJUST", qtyMilli: 1_000_000, unitCostPaisa: 500 * RS } });
      const cust = (name: string) => tx.customer.create({ data: { name: `verify-acc ${name}` } });
      for (const kind of ["CASH", "BANK"] as const) {
        if (!(await tx.moneyAccount.findFirst({ where: { kind } }))) await tx.moneyAccount.create({ data: { name: kind, kind } });
      }
      const cashAccount = await tx.moneyAccount.findFirstOrThrow({ where: { kind: "CASH" } });
      const cashOn = async (from: Date, to: Date) =>
        (await tx.moneyMovement.aggregate({ where: { accountId: cashAccount.id, date: { gte: from, lt: to } }, _sum: { amountPaisa: true } }))._sum.amountPaisa ?? 0;

      async function bill(c: { id: string; name: string }, qty: number, rateRs: number, cashRs: number, at?: { date?: Date; createdAt?: Date }) {
        const lines = [{ productId: product.id, colorId: null, description: null, unit: "pcs", qtyMilli: qty * 1000, ratePaisa: rateRs * RS, unitCostPaisa: 500 * RS, isSample: false }];
        const inv = await tx.invoice.create({
          data: { customerId: c.id, method: cashRs ? "CASH" : "UDHAAR", ...(at?.date ? { date: at.date } : {}), ...(at?.createdAt ? { createdAt: at.createdAt } : {}), items: { create: lines } },
        });
        await writeSaleStock(tx, inv.id, lines);
        await writeInvoicePayments(tx, { invoiceId: inv.id, invoiceNumber: inv.number, customerName: c.name, note: `Invoice #${inv.number}`, date: at?.date }, cashRs ? [{ method: "CASH", amountPaisa: cashRs * RS }] : []);
        return inv;
      }

      // ---------------------------------------------------------------------
      heading("R4. A reversed payment is kept, not deleted");
      {
        const c = await cust("reverse");
        await bill(c, 10, 1000, 0); // owes 10,000
        const p = await recordCustomerPaymentTx(tx, { customerId: c.id, customerName: c.name, amountPaisa: 90_000 * RS, method: "CASH" });
        check("typo payment leaves an advance", await getCustomerBalance(c.id), -80_000 * RS);
        check("reversal goes through", (await reverseCustomerPaymentTx(tx, p.id, { reason: "typed 90,000 for 9,000" })).ok, true);
        check("customer owes the bill again", await getCustomerBalance(c.id), 10_000 * RS);
        const row = await tx.payment.findUniqueOrThrow({ where: { id: p.id } });
        check("payment row still exists", Boolean(row), true);
        check("marked reversed with the reason", [row.reversedAt !== null, row.reverseNote], [true, "typed 90,000 for 9,000"]);
        const st = (await buildStatement(c.id))!;
        check("statement shows the payment and its reversal", st.rows.filter((r) => r.kind.startsWith("Payment")).map((r) => [r.kind, r.debit, r.credit]), [
          ["Payment (CASH)", 0, 90_000 * RS],
          ["Payment (CASH) reversed", 90_000 * RS, 0],
        ]);
        check("statement closing = what is owed", st.closing, 10_000 * RS);
        check("reversed payment has no second Reverse link", st.rows.every((r) => r.paymentId === null || !r.kind.includes("reversed")), true);
        check("reversing twice is refused", (await reverseCustomerPaymentTx(tx, p.id)).ok, false);
      }

      // ---------------------------------------------------------------------
      heading("R5. When a void's money reversal is dated");
      {
        const c = await cust("void-dates");
        const old = await bill(c, 1, 2000, 2000, { date: daysAgo(3), createdAt: daysAgo(3) });
        const before = await cashOn(daysAgo(4), daysAgo(2));
        await voidInvoiceTx(tx, old.id, { userId: null, reason: "test" });
        check("voided days later: the bill's old day keeps its cash", await cashOn(daysAgo(4), daysAgo(2)), before);
        check("voided days later: the reversal lands today", await cashOn(daysAgo(0.5), new Date(Date.now() + DAY)) <= -2000 * RS, true);

        const back = await bill(c, 1, 3000, 3000, { date: daysAgo(2) }); // entered today, dated 2 days ago
        const beforeBack = await cashOn(daysAgo(2.5), daysAgo(1.5));
        await voidInvoiceTx(tx, back.id, { userId: null, reason: "slip" });
        check("voided the day it was entered: its own day nets to zero", (await cashOn(daysAgo(2.5), daysAgo(1.5))) - beforeBack, -3000 * RS);
      }

      // ---------------------------------------------------------------------
      heading("R6. Closed books");
      {
        await tx.businessSettings.upsert({ where: { id: "default" }, create: { id: "default", booksClosedThrough: daysAgo(5) }, update: { booksClosedThrough: daysAgo(5) } });
        check("dating into a closed day is refused", (await closedPeriodError(daysAgo(10), "A bill")) !== null, true);
        check("today is open", await closedPeriodError(new Date(), "A bill"), null);
        const c = await cust("closed");
        const inClosed = await bill(c, 1, 1000, 0, { date: daysAgo(10), createdAt: daysAgo(10) });
        check("voiding a bill dated in a closed period is refused", (await voidInvoiceTx(tx, inClosed.id, { userId: null, reason: "x" })).ok, false);
        check("…and the bill is untouched", (await tx.invoice.findUniqueOrThrow({ where: { id: inClosed.id } })).status, "ACTIVE");
        await tx.businessSettings.update({ where: { id: "default" }, data: { booksClosedThrough: null } });
      }

      // ---------------------------------------------------------------------
      heading("R2. Bills lock after the day they were entered");
      {
        check("entered today: editable", editLockError({ number: 1, createdAt: new Date() }), null);
        check("entered yesterday: locked, points to Re-issue", (editLockError({ number: 1, createdAt: daysAgo(1) }) ?? "").includes("Re-issue"), true);
        check("same cash payments count as unchanged", sameMoney([{ method: "CASH", amountPaisa: 500, chequeId: null }], [{ method: "CASH", amountPaisa: 500 }]), true);
        check("a changed amount is a change", sameMoney([{ method: "CASH", amountPaisa: 500, chequeId: null }], [{ method: "CASH", amountPaisa: 600 }]), false);
        check("cheques always rewrite", sameMoney([{ method: "CHEQUE", amountPaisa: 500, chequeId: "x" }], [{ method: "CHEQUE", amountPaisa: 500 }]), false);
      }

      // ---------------------------------------------------------------------
      heading("R7 / R9. Selling past stock, Cash Sale on credit");
      {
        check("staff cannot sell past stock", shortStockError({ confirmShortStock: true, shortStockReason: "x" }, "STAFF") !== null, true);
        check("owner needs a reason", shortStockError({ confirmShortStock: true }, "OWNER") !== null, true);
        check("owner with a reason may", shortStockError({ confirmShortStock: true, shortStockReason: "goods arrived" }, "OWNER"), null);
        check("Cash Sale with Rs 500 unpaid is refused", cashSaleError(true, 500 * RS) !== null, true);
        check("Cash Sale with 5 paisa rounding is allowed", cashSaleError(true, 5), null);
        check("named customer may buy on credit", cashSaleError(false, 500 * RS), null);
      }

      current = null;
      throw new Rollback();
    },
    { maxWait: 15_000, timeout: 120_000 }
  );
} catch (e) {
  if (!(e instanceof Rollback)) throw e;
}
const left = await base.customer.count({ where: { name: { startsWith: "verify-acc" } } });
check("no fixture data left behind", left, 0);
await base.$disconnect();
console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
