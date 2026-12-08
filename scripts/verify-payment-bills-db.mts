// Database checks for payments received against bills and for taking a bill
// off a payment (client request 2026-12-08). Runs every case inside one
// transaction that is rolled back, against a LOCAL database only.
//   TEST_DATABASE_URL=postgresql://...@localhost/... npx tsx scripts/verify-payment-bills-db.mts
import "dotenv/config";
import { PrismaClient, type Prisma } from "../src/generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const isLocal = ["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname);
if (!isLocal) {
  console.error("verify:payment-bills-db only runs against a local database. Set TEST_DATABASE_URL to one.");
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
const { recordCustomerPaymentTx, reverseCustomerPaymentTx, removeBillFromPaymentTx } = await import("../src/lib/customer-payments.js");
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
      const product = await tx.product.create({ data: { code: "VPB-P", name: "verify-pbdb product", latestCostPaisa: 100 * RS } });

      let seq = 0;
      const cust = (name: string, openingRs = 0) =>
        tx.customer.create({ data: { name: `verify-pbdb ${++seq} ${name}`, openingBalancePaisa: openingRs * RS } });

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
      async function agingFor(c: { id: string }) {
        const row = (await getAging()).find((a) => a.customerId === c.id);
        return row ? { total: row.total / RS, oldestDays: row.oldestDays } : null;
      }

      // -------------------------------------------------------------------
      heading("A. Receiving a payment against bills");
      {
        const c = await cust("lump");
        const b1 = await bill(c, 10_000, 40), b2 = await bill(c, 20_000, 20), b3 = await bill(c, 5_000, 5);
        const p = await pay(c, 35_000, "CASH", [[b1.id, 10_000], [b2.id, 20_000], [b3.id, 5_000]]);
        check("A1 lump sum against all three bills: every bill owes 0", await owing(c), [0, 0, 0]);
        check("A1 balance is 0", await balance(c), 0);
        check("A1 three links saved", await tx.paymentAllocation.count({ where: { paymentId: p.id } }), 3);
        check("A1 cash in = 35,000", await netIn(cash, c), 35_000);
        check("A1 aging does not list the customer (owes nothing)", await agingFor(c), null);
        const st = (await buildStatement(c.id))!;
        const row = st.rows.find((r) => r.kind.startsWith("Payment"));
        check("A1 statement row names the bills", row?.kind, `Payment (CASH) — bill #${b1.number}, #${b2.number}, #${b3.number}`);
      }
      {
        const c = await cust("newest-only");
        const b1 = await bill(c, 10_000, 40), b2 = await bill(c, 20_000, 20), b3 = await bill(c, 5_000, 5);
        await pay(c, 5_000, "CASH", [[b3.id, 5_000]]);
        check("A2 payment linked to the NEWEST bill pays that bill, not the oldest", await owing(c), [10_000, 20_000, 0]);
        check("A2 aging: oldest unpaid is still bill 1 (40 days)", (await agingFor(c))?.oldestDays, 40);
        void b1; void b2;
      }
      {
        const c = await cust("part-link");
        const b1 = await bill(c, 10_000, 40), b2 = await bill(c, 20_000, 20), b3 = await bill(c, 5_000, 5);
        await pay(c, 18_000, "CASH", [[b2.id, 8_000]]);
        check("A3 8,000 on bill 2 and 10,000 free: free money pays the oldest bill", await owing(c), [0, 12_000, 5_000]);
        check("A3 balance = 17,000", await balance(c), 17_000);
        check("A3 aging total = balance", (await agingFor(c))?.total, 17_000);
        void b1; void b3;
      }
      {
        const c = await cust("unlinked");
        await bill(c, 10_000, 40); await bill(c, 20_000, 20);
        await pay(c, 15_000, "CASH");
        check("A4 payment with no bills ticked = oldest first (old behaviour)", await owing(c), [0, 15_000]);
        const st = (await buildStatement(c.id))!;
        check("A4 statement row has no bill words", st.rows.find((r) => r.kind.startsWith("Payment"))?.kind, "Payment (CASH)");
      }
      {
        const c = await cust("online");
        const b1 = await bill(c, 7_000, 10);
        await pay(c, 7_000, "ONLINE", [[b1.id, 7_000]]);
        check("A5 online payment goes to the bank", [await netIn(bank, c), await netIn(cash, c)], [7_000, 0]);
        check("A5 bill paid", await owing(c), [0]);
      }

      // -------------------------------------------------------------------
      heading("B. Take a bill off: keep as advance");
      {
        const c = await cust("advance");
        const b1 = await bill(c, 10_000, 40), b2 = await bill(c, 20_000, 20), b3 = await bill(c, 5_000, 5);
        const p = await pay(c, 25_000, "CASH", [[b2.id, 20_000], [b3.id, 5_000]]);
        check("B0 before: bill 1 owes, bills 2-3 paid", await owing(c), [10_000, 0, 0]);
        const a = await allocOf(p.id, b3.id);
        const r = await removeBillFromPaymentTx(tx, a.id, "ADVANCE", {});
        check("B1 remove bill 3 as advance succeeds", r.ok, true);
        check("B1 only bill 2 stays linked", (await tx.paymentAllocation.findMany({ where: { paymentId: p.id } })).map((x) => x.invoiceId), [b2.id]);
        check("B1 payment amount unchanged and not reversed", await tx.payment.findUniqueOrThrow({ where: { id: p.id } }).then((x) => [x.amountPaisa / RS, x.reversedAt]), [25_000, null]);
        check("B1 cash unchanged (25,000 in, nothing out)", await netIn(cash, c), 25_000);
        check("B1 balance unchanged", await balance(c), 10_000);
        check("B1 the freed 5,000 now settles the oldest bill", await owing(c), [5_000, 0, 5_000]);
        const again = await removeBillFromPaymentTx(tx, a.id, "ADVANCE", {});
        check("B2 removing the same bill twice is refused", again, { ok: false, error: "That bill is no longer on this payment. Refresh the page." });
        void b1;
      }
      {
        const c = await cust("cheque-advance");
        const b1 = await bill(c, 9_000, 15);
        const p = await pay(c, 9_000, "CHEQUE", [[b1.id, 9_000]]);
        const r = await removeBillFromPaymentTx(tx, (await allocOf(p.id, b1.id)).id, "ADVANCE", {});
        check("B3 cheque payment: keep as advance is allowed", r.ok, true);
        check("B3 money still counts (cheque pending)", await balance(c), 0);
      }

      // -------------------------------------------------------------------
      heading("C. Take a bill off: reduce the payment");
      {
        const c = await cust("reduce");
        const b1 = await bill(c, 10_000, 40), b2 = await bill(c, 20_000, 20), b3 = await bill(c, 5_000, 5);
        const p = await pay(c, 35_000, "CASH", [[b1.id, 10_000], [b2.id, 20_000], [b3.id, 5_000]]);
        const r = await removeBillFromPaymentTx(tx, (await allocOf(p.id, b3.id)).id, "REDUCE", {});
        check("C1 reduce succeeds and re-enters the rest", r.ok && r.newPaymentId !== null, true);
        const old = await tx.payment.findUniqueOrThrow({ where: { id: p.id } });
        check("C1 original payment kept, marked reversed with reason", [old.reversedAt !== null, old.reverseNote], [true, `Bill #${b3.number} taken off (Rs 5,000.00)`]);
        const fresh = r.ok && r.newPaymentId ? await tx.payment.findUniqueOrThrow({ where: { id: r.newPaymentId }, include: { allocations: true } }) : null;
        check("C1 new payment = 30,000 cash", [fresh?.amountPaisa, fresh?.method], [30_000 * RS, "CASH"]);
        check("C1 new payment carries bills 1 and 2 only", fresh?.allocations.map((a) => [a.invoiceId, a.amountPaisa / RS]).sort(), [[b1.id, 10_000], [b2.id, 20_000]].sort());
        check("C1 new payment note says what happened", fresh?.note.startsWith(`Re-entered without bill #${b3.number} (was Rs 35,000.00 on`), true);
        check("C1 cash nets to +30,000 (35,000 in, 35,000 out, 30,000 in)", await netIn(cash, c), 30_000);
        check("C1 bill 3 owes again, bills 1-2 paid", await owing(c), [0, 0, 5_000]);
        check("C1 balance = 5,000", await balance(c), 5_000);
        check("C1 aging total = 5,000", (await agingFor(c))?.total, 5_000);
        const st = (await buildStatement(c.id))!;
        check("C1 statement shows payment, reversal, re-entry", st.rows.filter((r) => r.kind.startsWith("Payment")).map((r) => [r.kind.replace(/ — .*/, ""), r.debit / RS, r.credit / RS]), [
          ["Payment (CASH)", 0, 35_000],
          ["Payment (CASH) reversed", 35_000, 0],
          ["Payment (CASH)", 0, 30_000],
        ]);
        check("C1 closing balance on statement = 5,000", st.closing / RS, 5_000);
        // C6: reduce again on the re-entered payment
        const r2 = await removeBillFromPaymentTx(tx, (await allocOf(r.ok ? r.newPaymentId! : "", b2.id)).id, "REDUCE", {});
        check("C6 the re-entered payment can be reduced again", r2.ok && r2.newPaymentId !== null, true);
        check("C6 cash nets to +10,000", await netIn(cash, c), 10_000);
        check("C6 bills: 1 paid, 2 and 3 owe", await owing(c), [0, 20_000, 5_000]);
        const r3 = await removeBillFromPaymentTx(tx, (await allocOf(p.id, b1.id)).id, "ADVANCE", {});
        check("C5 a bill on a reversed payment can't be taken off", r3, { ok: false, error: "This payment was reversed. Its bills no longer count." });
      }
      {
        const c = await cust("reduce-all");
        const b1 = await bill(c, 6_000, 10);
        const p = await pay(c, 6_000, "CASH", [[b1.id, 6_000]]);
        const r = await removeBillFromPaymentTx(tx, (await allocOf(p.id, b1.id)).id, "REDUCE", {});
        check("C2 reducing the only bill = whole payment reversed, nothing re-entered", r.ok && r.newPaymentId, null);
        check("C2 cash nets to 0", await netIn(cash, c), 0);
        check("C2 bill owes in full", await owing(c), [6_000]);
        check("C2 only one payment row exists", await tx.payment.count({ where: { customerId: c.id } }), 1);
      }
      {
        const c = await cust("reduce-unlinked-part");
        const b1 = await bill(c, 4_000, 30), b2 = await bill(c, 6_000, 10);
        const p = await pay(c, 12_000, "CASH", [[b2.id, 6_000]]); // 6,000 linked, 6,000 advance
        const r = await removeBillFromPaymentTx(tx, (await allocOf(p.id, b2.id)).id, "REDUCE", {});
        check("C2b reduce keeps the unlinked part: re-entered 6,000 with no bills", r.ok ? await tx.payment.findUniqueOrThrow({ where: { id: r.newPaymentId! }, include: { allocations: true } }).then((x) => [x.amountPaisa / RS, x.allocations.length]) : null, [6_000, 0]);
        check("C2b free 6,000 settles bill 1 then 2,000 of bill 2", await owing(c), [0, 4_000]);
        void b1;
      }
      {
        const c = await cust("reduce-online");
        const b1 = await bill(c, 3_000, 20), b2 = await bill(c, 2_000, 10);
        const p = await pay(c, 5_000, "ONLINE", [[b1.id, 3_000], [b2.id, 2_000]]);
        const r = await removeBillFromPaymentTx(tx, (await allocOf(p.id, b2.id)).id, "REDUCE", {});
        check("C3 reduce on ONLINE works", r.ok, true);
        check("C3 bank nets to +3,000, cash untouched", [await netIn(bank, c), await netIn(cash, c)], [3_000, 0]);
        check("C3 re-entered payment is ONLINE", r.ok ? (await tx.payment.findUniqueOrThrow({ where: { id: r.newPaymentId! } })).method : null, "ONLINE");
      }
      {
        const c = await cust("reduce-cheque");
        const b1 = await bill(c, 8_000, 20), b2 = await bill(c, 2_000, 10);
        const p = await pay(c, 10_000, "CHEQUE", [[b1.id, 8_000], [b2.id, 2_000]]);
        const r = await removeBillFromPaymentTx(tx, (await allocOf(p.id, b2.id)).id, "REDUCE", {});
        check("C4 reduce on a cheque payment is refused", r, { ok: false, error: "A cheque payment can't be reduced. Keep the money as advance, or reverse the whole payment." });
        check("C4 nothing changed: both links stay, payment counts", [await tx.paymentAllocation.count({ where: { paymentId: p.id } }), (await tx.payment.findUniqueOrThrow({ where: { id: p.id } })).reversedAt], [2, null]);
        check("C4 bills still paid", await owing(c), [0, 0]);
      }

      // -------------------------------------------------------------------
      heading("D. Reversed payments and cheques");
      {
        const c = await cust("reverse-linked");
        const b1 = await bill(c, 10_000, 40), b2 = await bill(c, 4_000, 5);
        const p = await pay(c, 4_000, "CASH", [[b2.id, 4_000]]);
        await reverseCustomerPaymentTx(tx, p.id, { reason: "wrong customer" });
        check("D1 reversing a linked payment: its bill owes again", await owing(c), [10_000, 4_000]);
        check("D1 balance back to 14,000", await balance(c), 14_000);
        void b1;
      }
      {
        const c = await cust("cheque-bounce");
        const b1 = await bill(c, 10_000, 40), b2 = await bill(c, 4_000, 5);
        const p = await pay(c, 4_000, "CHEQUE", [[b2.id, 4_000]]);
        check("D2 pending cheque against bill 2 counts as paid", await owing(c), [10_000, 0]);
        await tx.cheque.update({ where: { id: p.chequeId! }, data: { status: "BOUNCED" } });
        check("D2 bounced cheque: bill 2 owes again", await owing(c), [10_000, 4_000]);
        check("D2 balance = 14,000", await balance(c), 14_000);
        check("D2 aging total = 14,000", (await agingFor(c))?.total, 14_000);
        void b1;
      }
      {
        const c = await cust("cheque-cleared");
        const b1 = await bill(c, 10_000, 40), b2 = await bill(c, 4_000, 5);
        const p = await pay(c, 4_000, "CHEQUE", [[b2.id, 4_000]]);
        await tx.cheque.update({ where: { id: p.chequeId! }, data: { status: "CLEARED", clearedAt: new Date() } });
        check("D3 cleared cheque: bill 2 stays paid", await owing(c), [10_000, 0]);
        void b1;
      }

      // -------------------------------------------------------------------
      heading("E. Opening balance");
      {
        const c = await cust("opening", 10_000);
        const b1 = await bill(c, 5_000, 10);
        await pay(c, 5_000, "CASH", [[b1.id, 5_000]]);
        check("E1 linked payment pays the bill, opening 10,000 still owed", await owing(c), [0]);
        check("E1 balance = 10,000 (the opening)", await balance(c), 10_000);
        check("E1 aging total = 10,000", (await agingFor(c))?.total, 10_000);
      }
      {
        const c = await cust("advance-opening", -5_000);
        const b1 = await bill(c, 6_000, 30), b2 = await bill(c, 4_000, 10);
        await pay(c, 4_000, "CASH", [[b2.id, 4_000]]);
        check("E2 negative opening (advance) pays the oldest bill after linked money", await owing(c), [1_000, 0]);
        check("E2 balance = 1,000", await balance(c), 1_000);
        void b1;
      }

      // -------------------------------------------------------------------
      heading("F. Voided bills and data rules");
      {
        const c = await cust("void");
        const b1 = await bill(c, 10_000, 40), b2 = await bill(c, 4_000, 5);
        await pay(c, 4_000, "CASH", [[b2.id, 4_000]]);
        const v = await voidInvoiceTx(tx, b2.id, { userId: null, reason: "billed twice" });
        check("F1 voiding a linked bill works", v.ok, true);
        check("F1 its linked money becomes free and pays the oldest bill", await owing(c), [6_000]);
        check("F1 balance = 6,000", await balance(c), 6_000);
        check("F1 aging total = balance", (await agingFor(c))?.total, 6_000);
        void b1;
      }
      {
        const c = await cust("dup");
        const b1 = await bill(c, 1_000, 5);
        const p = await pay(c, 1_000, "CASH", [[b1.id, 1_000]]);
        let refused = false;
        try {
          await tx.$executeRaw`SAVEPOINT dup`;
          await tx.paymentAllocation.create({ data: { paymentId: p.id, invoiceId: b1.id, amountPaisa: 100 } });
        } catch {
          refused = true;
        }
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT dup`;
        check("F2 the same bill can't be linked twice to one payment", refused, true);
      }

      // -------------------------------------------------------------------
      heading("G. Every fixture customer: aging total = statement balance");
      {
        const fixtures = await tx.customer.findMany({ where: { name: { startsWith: "verify-pbdb" } } });
        const aging = new Map((await getAging()).map((a) => [a.customerId, a.total]));
        const bad: string[] = [];
        for (const c of fixtures) {
          const bal = await getCustomerBalance(c.id);
          const st = (await buildStatement(c.id))!;
          const owed = (await owing(c)).reduce((s, x) => s + x, 0) * RS + Math.max(0, c.openingBalancePaisa);
          const expectAging = Math.max(0, bal);
          if ((aging.get(c.id) ?? 0) !== expectAging || st.closing !== bal) bad.push(`${c.name}: aging ${aging.get(c.id)}, balance ${bal}, statement ${st.closing}`);
          if (bal >= 0 && Math.round(owed) !== bal && c.openingBalancePaisa >= 0) bad.push(`${c.name}: bills+opening ${owed} vs balance ${bal}`);
        }
        check(`G1 ${fixtures.length} customers: aging, statement and bills all agree`, bad, []);
      }

      current = null;
      throw new Rollback();
    },
    { maxWait: 15_000, timeout: 120_000 }
  );
} catch (e) {
  if (!(e instanceof Rollback)) throw e;
}
const left = await base.customer.count({ where: { name: { startsWith: "verify-pbdb" } } });
check("no fixture data left behind", left, 0);
await base.$disconnect();
console.log(failures ? `\n${failures} of ${count} check(s) failed.` : `\nAll ${count} checks passed.`);
process.exit(failures ? 1 : 0);
