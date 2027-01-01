/**
 * The four ways Abdullah's books went wrong in December 2026 can't happen again:
 * a customer's cheque that never reached their account, a walk-in return saved
 * as credit, old-bill cash counted on top of the opening balance, and the same
 * cheque entered twice.
 *
 *   npm run verify:known-gaps
 *
 * Runs the real save actions. Writes its own records and removes them at the end.
 * LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:known-gaps only runs against a local database. Set TEST_DATABASE_URL to one.");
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
const { createInvoice } = await import("../src/app/(app)/billing/actions.js");
const { createCheque, setChequeStatus } = await import("../src/app/(app)/cheques/actions.js");
const { recordCustomerPayment } = await import("../src/app/(app)/customers/actions.js");
const { createReturn } = await import("../src/app/(app)/returns/actions.js");
const { getCustomerBalance } = await import("../src/lib/receivables.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
const fd = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};

const tag = `zz-gaps-${Date.now()}`;
const started = new Date();
const owner = await prisma.user.findFirstOrThrow({ where: { role: "OWNER" } });
signedIn.user = { id: owner.id, name: owner.name, username: owner.username, role: "OWNER" };
const cash = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "CASH" }, orderBy: { createdAt: "asc" } });
const cashNow = async () => (await prisma.moneyMovement.aggregate({ where: { accountId: cash.id }, _sum: { amountPaisa: true } }))._sum.amountPaisa ?? 0;
const customer = await prisma.customer.create({ data: { name: tag, openingBalancePaisa: 1_000_00 } });
const walkIn = (await prisma.customer.findFirst({ where: { isCashCustomer: true } })) ?? (await prisma.customer.create({ data: { name: `${tag} cash`, isCashCustomer: true } }));
const custom = (rateRs: number) => ({ description: `${tag} item`, qty: 1, rateRs, costRs: 1 });

try {
  console.log("A cheque added on the Cheques page");
  {
    const c = { number: `${tag}-1`, bank: "UBL", amountRs: "400", direction: "RECEIVED" };
    check("needs to say whose it is", (await createCheque(fd(c))).ok, false);
    check("a customer's name can't hide under \"not from a customer\"", (await createCheque(fd({ ...c, from: "OTHER", partyName: tag.toUpperCase() }))).ok, false);
    check("with the customer picked, it saves", (await createCheque(fd({ ...c, from: customer.id }))).ok, true);
    check("and comes off what they owe", await getCustomerBalance(customer.id), 600_00);
    const before = await cashNow();
    const q = await prisma.cheque.findFirstOrThrow({ where: { number: c.number } });
    check("it clears into Cash", (await setChequeStatus(fd({ chequeId: q.id, status: "CLEARED", accountId: cash.id }))).ok, true);
    check("the money is counted once", [(await cashNow()) - before, await getCustomerBalance(customer.id)], [400_00, 600_00]);
    check("the same cheque on the Cheques page again is refused", (await createCheque(fd({ ...c, from: customer.id }))).ok, false);
    check("and as a payment is refused", (await recordCustomerPayment(fd({ customerId: customer.id, amountRs: "400", method: "CHEQUE", chequeNumber: ` ${c.number} `, chequeBank: "ubl" }))).ok, false);
    const over = await createCheque(fd({ ...c, number: `${tag}-2`, amountRs: "900", from: customer.id }));
    check("more than they owe asks first", [over.ok, Boolean(over.overpay)], [false, true]);
    check("nothing was saved by asking", await prisma.cheque.count({ where: { number: `${tag}-2` } }), 0);
    check("money that isn't a customer's still saves", (await createCheque(fd({ ...c, number: `${tag}-3`, from: "OTHER", partyName: "Landlord" }))).ok, true);
    check("an issued cheque needs no customer", (await createCheque(fd({ ...c, number: `${tag}-4`, direction: "ISSUED", partyName: "Supplier" }))).ok, true);
    const b = await prisma.cheque.findFirstOrThrow({ where: { number: `${tag}-3` } });
    await setChequeStatus(fd({ chequeId: b.id, status: "BOUNCED" }));
    check("a bounced cheque can be entered again", (await createCheque(fd({ ...c, number: `${tag}-3`, from: "OTHER", partyName: "Landlord" }))).ok, true);
  }

  console.log("A walk-in return");
  {
    const items = [{ description: `${tag} item`, qty: 1, rateRs: 50, costRs: 1 }];
    const base = { customerId: walkIn.id, items, confirmMoreThanSold: true };
    const before = [await getCustomerBalance(walkIn.id), await cashNow()];
    check("can't be saved as credit", (await createReturn({ ...base, refundMethod: "CREDIT_TO_ACCOUNT" })).ok, false);
    check("nor when nothing is chosen", (await createReturn(base)).ok, false);
    const ok = await createReturn({ ...base, refundMethod: "CASH_REFUND" });
    check("a cash refund saves", ok.ok, true);
    check("cash goes down, the walk-in account stays", [await getCustomerBalance(walkIn.id), await cashNow()], [before[0], before[1] - 50_00]);
    check("a real customer can still be credited", (await createReturn({ ...base, customerId: customer.id, refundMethod: "CREDIT_TO_ACCOUNT" })).ok, true);
  }

  console.log("Cash typed on an old bill");
  {
    const till = await prisma.moneyAccount.create({ data: { name: `${tag} till`, kind: "CASH" } });
    await prisma.moneyMovement.create({ data: { accountId: till.id, type: "ADJUST", amountPaisa: 5_000_00, note: "Opening balance", date: new Date("2026-12-05T07:00:00Z") } });
    const bill = (date: string, extra: object = {}) =>
      createInvoice({ customerId: customer.id, date, isOld: true, items: [custom(300)], payments: [{ method: "CASH", amountRs: 100, accountId: till.id }], ...extra });
    const asked = await bill("2026-11-20");
    check("dated before the opening balance, it asks first", [asked.ok, "oldMoney" in asked && Boolean(asked.oldMoney)], [false, true]);
    check("nothing was saved by asking", await prisma.moneyMovement.count({ where: { accountId: till.id } }), 1);
    check("confirmed, it saves", (await bill("2026-11-20", { confirmOldMoney: true })).ok, true);
    check("dated after it, no question", (await bill("2026-12-20")).ok, true);
    check("with nothing paid, no question", (await bill("2026-11-20", { payments: [] })).ok, true);
  }
} catch (e) {
  failures++;
  console.error("  FAIL  stopped:", e);
} finally {
  const parties = [customer.id];
  const notes = await prisma.creditNote.findMany({ where: { OR: [{ customerId: { in: parties } }, { items: { some: { description: `${tag} item` } } }] }, select: { id: true, number: true } });
  const bills = await prisma.invoice.findMany({ where: { customerId: { in: parties } }, select: { id: true, number: true } });
  const cheques = await prisma.cheque.findMany({ where: { number: { startsWith: tag } }, select: { id: true } });
  const since = { gte: started };
  await prisma.moneyMovement.deleteMany({ where: { OR: [{ account: { name: `${tag} till` } }, { note: { contains: tag } }, { date: since, note: { in: notes.map((n) => `Refund on credit note #${n.number}`) } }] } });
  await prisma.creditNote.deleteMany({ where: { id: { in: notes.map((n) => n.id) } } });
  await prisma.invoice.deleteMany({ where: { id: { in: bills.map((b) => b.id) } } });
  await prisma.payment.deleteMany({ where: { customerId: { in: parties } } });
  await prisma.cheque.deleteMany({ where: { id: { in: cheques.map((c) => c.id) } } });
  await prisma.moneyAccount.deleteMany({ where: { name: `${tag} till` } });
  await prisma.auditLog.deleteMany({ where: { createdAt: since, userId: owner.id } });
  await prisma.customer.deleteMany({ where: { OR: [{ id: customer.id }, { name: `${tag} cash` }] } });
  await prisma.$disconnect();
}
console.log(failures ? `${failures} check(s) FAILED.` : "All checks passed.");
process.exit(failures ? 1 : 0);
