// Database checks for putting a payment's advance against a bill (client
// request 2026-12-09), using the client's own case. Runs inside one transaction
// that is rolled back, against a LOCAL database only.
//   TEST_DATABASE_URL=postgresql://...@localhost/... npx tsx scripts/verify-put-against-bill.mts
import "dotenv/config";
import { PrismaClient, type Prisma } from "../src/generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const isLocal = ["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname);
if (!isLocal) {
  console.error("verify:put-against-bill only runs against a local database. Set TEST_DATABASE_URL to one.");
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
const { getCustomerBalance, getLaterPaidByInvoice, getAging, sumLines } = await import("../src/lib/receivables.js");
const { recordCustomerPaymentTx, reverseCustomerPaymentTx, removeBillFromPaymentTx, addBillToPaymentTx, billsOwingBeforeAdvance } = await import("../src/lib/customer-payments.js");
const { buildStatement } = await import("../src/lib/statement.js");

const RS = 100;
let failures = 0;
let count = 0;
function check(label: string, actual: unknown, expected: unknown) {
  count++;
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
      for (const kind of ["CASH", "BANK"] as const) {
        if (!(await tx.moneyAccount.findFirst({ where: { kind } }))) await tx.moneyAccount.create({ data: { name: kind, kind } });
      }
      const cash = await tx.moneyAccount.findFirstOrThrow({ where: { kind: "CASH" } });
      const bank = await tx.moneyAccount.findFirstOrThrow({ where: { kind: "BANK" } });
      const product = await tx.product.create({ data: { code: "VPAB-P", name: "verify-pab product", latestCostPaisa: 100 * RS } });

      let seq = 0;
      const cust = (name: string, openingRs = 0) =>
        tx.customer.create({ data: { name: `verify-pab ${++seq} ${name}`, openingBalancePaisa: openingRs * RS } });

      // A credit bill of `rs` rupees, `age` days old (older bills get lower numbers).
      async function bill(c: { id: string; name: string }, rs: number, age: number) {
        const lines = [{ productId: product.id, colorId: null, description: null, unit: "pcs", qtyMilli: 1000, ratePaisa: rs * RS, unitCostPaisa: 100 * RS, isSample: false }];
        const inv = await tx.invoice.create({ data: { customerId: c.id, method: "UDHAAR", date: daysAgo(age), items: { create: lines } } });
        await writeSaleStock(tx, inv.id, lines);
        await writeInvoicePayments(tx, { invoiceId: inv.id, invoiceNumber: inv.number, customerName: c.name, note: `Invoice #${inv.number}`, date: daysAgo(age) }, []);
        return inv;
      }
      async function owing(c: { id: string }) {
        const invs = await tx.invoice.findMany({ where: { customerId: c.id, status: "ACTIVE" }, include: { items: true, payments: true }, orderBy: [{ date: "asc" }, { number: "asc" }] });
        const later = await getLaterPaidByInvoice([c.id]);
        return invs.map((i) => (sumLines(i.items) - i.payments.reduce((s, p) => s + p.amountPaisa, 0) - (later.get(i.id) ?? 0)) / RS);
      }
      const balance = async (c: { id: string }) => (await getCustomerBalance(c.id)) / RS;
      async function netIn(account: { id: string }, c: { name: string }) {
        const ms = await tx.moneyMovement.findMany({ where: { accountId: account.id, note: { contains: c.name } } });
        return ms.reduce((s, m) => s + m.amountPaisa, 0) / RS;
      }
      const pay = (c: { id: string; name: string }, rs: number, method: "CASH" | "ONLINE" | "CHEQUE", links: [string, number][] = []) =>
        recordCustomerPaymentTx(tx, {
          customerId: c.id, customerName: c.name, amountPaisa: rs * RS, method,
          ...(method === "CHEQUE" ? { chequeNumber: "000123", chequeBank: "Test Bank" } : {}),
          allocations: links.map(([invoiceId, r]) => ({ invoiceId, amountPaisa: r * RS })),
        });
      const allocOf = (paymentId: string, invoiceId: string) =>
        tx.paymentAllocation.findUniqueOrThrow({ where: { paymentId_invoiceId: { paymentId, invoiceId } } });
      const link = (paymentId: string, invoiceId: string, rs: number) => addBillToPaymentTx(tx, { paymentId, invoiceId, amountPaisa: rs * RS });
      const err = (r: { ok: boolean; error?: string }) => (r.ok ? "ok" : r.error);
      const linkable = async (c: { id: string }) => (await billsOwingBeforeAdvance(tx, c.id)).map((b) => b.owingPaisa / RS);
      const movements = (c: { name: string }) => tx.moneyMovement.count({ where: { note: { contains: c.name } } });

      // -------------------------------------------------------------------
      heading("A. The client's case: three payments saved without a bill");
      {
        const c = await cust("badshah");
        const b = await bill(c, 62_310, 60);
        const p1 = await pay(c, 3_500, "CASH");
        const p2 = await pay(c, 13_800, "CASH");
        const p3 = await pay(c, 49_510, "CASH");
        const cashBefore = await netIn(cash, c);
        const movesBefore = await movements(c);
        check("A0 balance is -4,500 (advance)", await balance(c), -4_500);
        check("A0 bills table: the advance already settled the bill", await owing(c), [0]);
        check("A0 the bill can still take a link: owes 62,310 before advance", await linkable(c), [62_310]);

        check("A1 put the 3,500 against the bill", err(await link(p1.id, b.id, 3_500)), "ok");
        check("A1 put the 13,800 against the bill", err(await link(p2.id, b.id, 13_800)), "ok");
        check("A1 bill now owes 45,010 before advance", await linkable(c), [45_010]);
        check("A2 49,510 is more than the bill still owes: refused", err(await link(p3.id, b.id, 49_510)), "Bill #" + b.number + " only owes Rs 45,010.00 after the payments already against it.");
        check("A3 put 45,010 of the 49,510 against the bill", err(await link(p3.id, b.id, 45_010)), "ok");
        const left = await tx.payment.findUniqueOrThrow({ where: { id: p3.id }, include: { allocations: true } });
        check("A3 4,500 of that payment stays advance", (left.amountPaisa - left.allocations.reduce((s, a) => s + a.amountPaisa, 0)) / RS, 4_500);
        check("A4 balance unchanged (-4,500): linking moves no money", await balance(c), -4_500);
        check("A4 cash unchanged", await netIn(cash, c), cashBefore);
        check("A4 no cash/bank rows added", await movements(c), movesBefore);
        check("A4 payment dates unchanged", (await tx.payment.findMany({ where: { customerId: c.id }, select: { date: true } })).every((x) => x.date <= new Date()), true);
        const st = (await buildStatement(c.id))!;
        const details = st.rows.filter((r) => r.paymentId).map((r) => r.kind);
        check("A5 statement lines now name the bill", details.every((d) => d.includes(`#${b.number}`)), true);
        check("A5 statement closing still -4,500", st.closing / RS, -4_500);
        check("A6 nothing left on the bill to link", await linkable(c), [0]);
      }

      heading("B. The other way: reverse the 49,510 and enter 45,010 against the bill");
      {
        const c = await cust("reverse");
        const b = await bill(c, 62_310, 60);
        await pay(c, 3_500, "CASH");
        await pay(c, 13_800, "CASH");
        const p3 = await pay(c, 49_510, "CASH");
        const r = await reverseCustomerPaymentTx(tx, p3.id, { reason: "typed 49,510 for 45,010" });
        check("B1 reverse with a reason works", r.ok, true);
        check("B1 customer owes 45,010 again", await balance(c), 45_010);
        await pay(c, 45_010, "CASH", [[b.id, 45_010]]);
        check("B2 after 45,010 against the bill: balance 0", await balance(c), 0);
        check("B2 cash in = 3,500 + 13,800 + 45,010", await netIn(cash, c), 62_310);
      }

      heading("C. Refusals and edge cases");
      {
        const c = await cust("edges");
        const other = await cust("other");
        const b1 = await bill(c, 10_000, 30), b2 = await bill(c, 8_000, 10);
        const ob = await bill(other, 5_000, 10);
        const p = await pay(c, 12_000, "CASH");
        check("C1 more than the payment's advance: refused", err(await link(p.id, b1.id, 12_001)), "Only Rs 12,000.00 of this payment is advance (not against a bill).");
        check("C2 another customer's bill: refused", err(await link(p.id, ob.id, 1_000)), "That bill is not one of this customer's active bills. Refresh the page.");
        check("C3 zero: refused", err(await link(p.id, b1.id, 0)), "Enter an amount more than zero.");
        check("C4 4,000 then 3,000 to the same bill", [err(await link(p.id, b1.id, 4_000)), err(await link(p.id, b1.id, 3_000))], ["ok", "ok"]);
        check("C4 one link of 7,000", (await allocOf(p.id, b1.id)).amountPaisa / RS, 7_000);
        check("C5 split the rest to the second bill", err(await link(p.id, b2.id, 5_000)), "ok");
        check("C5 nothing left as advance", err(await link(p.id, b2.id, 1)), "Only Rs 0.00 of this payment is advance (not against a bill).");
        check("C6 bills owe 3,000 + 3,000 = balance 6,000", [await owing(c), await balance(c)], [[3_000, 3_000], 6_000]);
        const a = await allocOf(p.id, b2.id);
        check("C7 Remove → Keep as advance gives the 5,000 back", (await removeBillFromPaymentTx(tx, a.id, "ADVANCE")).ok, true);
        check("C7 and it can be put back", err(await link(p.id, b2.id, 5_000)), "ok");

        const v = await bill(c, 2_000, 2);
        const p2 = await pay(c, 2_000, "CASH");
        await voidInvoiceTx(tx, v.id, "test void");
        check("C8 a voided bill: refused", err(await link(p2.id, v.id, 2_000)), "That bill is not one of this customer's active bills. Refresh the page.");
        await reverseCustomerPaymentTx(tx, p2.id, { reason: "test" });
        check("C9 a reversed payment: refused", err(await link(p2.id, b2.id, 1_000)), "This payment was reversed, so it can't be put against a bill.");
        const chq = await pay(c, 1_000, "CHEQUE");
        await tx.cheque.update({ where: { id: chq.chequeId! }, data: { status: "BOUNCED" } });
        check("C10 a bounced cheque: refused", err(await link(chq.id, b2.id, 1_000)), "This cheque bounced, so the payment doesn't count against any bill.");
        check("C11 a missing payment: refused", err(await link("nope", b2.id, 1)), "Payment not found. Refresh the page.");
      }

      current = null;
      throw new Rollback();
    },
    { maxWait: 15_000, timeout: 120_000 }
  );
} catch (e) {
  if (!(e instanceof Rollback)) throw e;
}
const leftOver = await base.customer.count({ where: { name: { startsWith: "verify-pab" } } });
check("no fixture data left behind", leftOver, 0);
await base.$disconnect();
console.log(failures ? `\n${failures} of ${count} check(s) failed.` : `\nAll ${count} checks passed.`);
process.exit(failures ? 1 : 0);
