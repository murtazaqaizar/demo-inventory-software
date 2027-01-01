/**
 * Money and stock stay right when a bill, its cheque or its goods come back:
 * bounced and cleared cheques, voids, returns, cheque payments, quotations,
 * taking back added stock, and two people saving the same bill at once.
 *
 *   npm run verify:bill-safety
 *
 * Runs the real save actions. Writes its own records and removes them at the end.
 * LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:bill-safety only runs against a local database. Set TEST_DATABASE_URL to one.");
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
const { setChequeStatus } = await import("../src/app/(app)/cheques/actions.js");
const { createReturn, getReturnBills } = await import("../src/app/(app)/returns/actions.js");
const { recordMovement } = await import("../src/app/(app)/products/actions.js");
const { recordCustomerPayment } = await import("../src/app/(app)/customers/actions.js");
const { saveQuotation } = await import("../src/app/(app)/quotations/actions.js");
const { getCustomerBalance, getLaterPaidByInvoice, getOutstandingBills } = await import("../src/lib/receivables.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
const heading = (t: string) => console.log(`\n${t}`);

const TAG = `ZZBILL${randomBytes(3).toString("hex")}`;
const oldMoney = (await prisma.moneyMovement.findMany({ select: { id: true } })).map((m) => m.id);
const user = await prisma.user.create({ data: { name: TAG, username: TAG.toLowerCase(), passwordHash: "x", role: "OWNER" } });
signedIn.user = { id: user.id, name: user.name, username: user.username, role: "OWNER" };

const fd = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
type Saved = { ok: boolean; error?: string; invoiceId?: string; moreThanSold?: string };
const must = (r: unknown) => {
  if (!(r as Saved).ok) throw new Error(JSON.stringify(r));
  return r as { ok: true; invoiceId: string };
};
let n = 0;
// A new customer, and a product with 10 on the shelf that cost Rs 500 each.
const fresh = async () => {
  n++;
  const c = await prisma.customer.create({ data: { name: `${TAG} ${n}` } });
  const p = await prisma.product.create({ data: { code: `${TAG}-${n}`, name: `${TAG} item ${n}`, latestCostPaisa: 50_000 } });
  must(await recordMovement(fd({ productId: p.id, kind: "ADJUST", qty: "10" })));
  return { c, p };
};
const stock = async (productId: string) =>
  ((await prisma.stockMovement.aggregate({ where: { productId }, _sum: { qtyMilli: true } }))._sum.qtyMilli ?? 0) / 1000;
const money = async () => ((await prisma.moneyMovement.aggregate({ _sum: { amountPaisa: true } }))._sum.amountPaisa ?? 0) / 100;
const owes = async (customerId: string) => (await getCustomerBalance(customerId)) / 100;
const input = (c: string, p: string, qty: number, payments: unknown[] = []) => ({ customerId: c, items: [{ productId: p, qty, rateRs: 1000 }], payments });
const bill = async (c: string, p: string, qty: number, payments: unknown[] = [], extra = {}) =>
  must(await createInvoice({ ...input(c, p, qty, payments), ...extra })).invoiceId;
const edit = (invoiceId: string, c: string, p: string, qty: number, payments: unknown[] = []) =>
  editInvoice({ ...input(c, p, qty, payments), invoiceId }) as Promise<Saved>;
const voidBill = (invoiceId: string) => voidInvoice(fd({ invoiceId, reason: "test" }));
const cash = (amountRs: number) => [{ method: "CASH", amountRs }];
const cheque = [{ method: "CHEQUE", amountRs: 5000, chequeNumber: `${TAG}-7`, chequeBank: "Test Bank", chequeDate: "2026-12-05" }];
const chequeOf = async (invoiceId: string) => (await prisma.invoicePayment.findFirstOrThrow({ where: { invoiceId }, include: { cheque: true } })).cheque!;
const setCheque = (chequeId: string, status: string, destination = "BANK") => setChequeStatus(fd({ chequeId, status, destination }));
const goBack = (customerId: string, productId: string, qty: number, extra = {}) =>
  createReturn({ customerId, refundMethod: "CREDIT_TO_ACCOUNT", items: [{ productId, qty, rateRs: 1000 }], ...extra }) as Promise<Saved>;

try {
  heading("A cheque taken on a bill");
  {
    const { c, p } = await fresh();
    const id = await bill(c.id, p.id, 5, cheque);
    check("a pending cheque counts as paid", await owes(c.id), 0);
    must(await setCheque((await chequeOf(id)).id, "BOUNCED"));
    check("bounced: the customer owes the bill again", await owes(c.id), 5000);
    const party = (await getOutstandingBills()).find((r) => r.customerId === c.id);
    check("  and the bill is on the unpaid list", party ? party.totalPaisa : 0, 500_000);
    check("  and it can't be edited away", [(await edit(id, c.id, p.id, 5, cheque)).error?.includes("bounced"), (await chequeOf(id)).status], [true, "BOUNCED"]);
  }
  for (const place of ["BANK", "CASH"]) {
    const { c, p } = await fresh();
    const before = await money();
    const id = await bill(c.id, p.id, 5, cheque);
    const q = await chequeOf(id);
    const both = await Promise.all([setCheque(q.id, "CLEARED", place), setCheque(q.id, "CLEARED", place)]);
    check(`two people clearing it into ${place} at once: one does`, [both.filter((r) => r.ok).length, (await money()) - before], [1, 5000]);
    check("a bill with a cleared cheque can't be edited", (await edit(id, c.id, p.id, 5, cheque)).error?.includes("already cleared"), true);
    must(await voidBill(id));
    check("voided: the money goes back out", [(await money()) - before, await owes(c.id), await stock(p.id)], [0, 0, 10]);
    const back = await prisma.moneyMovement.findFirstOrThrow({ where: { id: { notIn: oldMoney }, type: "VOID_REVERSAL", note: { contains: q.number } }, orderBy: { date: "desc" }, include: { account: true } });
    check("  from the account it went into", back.account.kind, place);
    check("  and the cheque stays Cleared", (await prisma.cheque.findUniqueOrThrow({ where: { id: q.id } })).status, "CLEARED");
  }
  {
    const { c, p } = await fresh();
    const before = await money();
    const id = await bill(c.id, p.id, 5, cheque);
    must(await edit(id, c.id, p.id, 6, cheque));
    const q = await chequeOf(id);
    check("a pending cheque can still be edited, and keeps its number", [q.status, q.number, await owes(c.id)], ["PENDING", `${TAG}-7`, 1000]);
    must(await voidBill(id));
    check("voided while pending: marked Bounced, no money moves", [(await prisma.cheque.findUniqueOrThrow({ where: { id: q.id } })).status, (await money()) - before], ["BOUNCED", 0]);
  }

  heading("A customer paying later by cheque");
  {
    const { c, p } = await fresh();
    const before = await money();
    const id = await bill(c.id, p.id, 5);
    const pay = (over = {}) => recordCustomerPayment(fd({ customerId: c.id, amountRs: "5000", method: "CHEQUE", [`bill_${id}`]: "5000", chequeNumber: "222", chequeBank: "Test", ...over }));
    must(await pay());
    const payment = await prisma.payment.findFirstOrThrow({ where: { customerId: c.id }, include: { cheque: true, allocations: true } });
    check("it is in the cheque register, pending", [payment.cheque?.status, payment.cheque?.number, payment.cheque?.amountPaisa, payment.cheque?.partyName], ["PENDING", "222", 500_000, c.name]);
    check("the debt is settled, no money in yet", [await owes(c.id), (await money()) - before], [0, 0]);
    must(await setCheque(payment.cheque!.id, "BOUNCED"));
    check("bounced: the customer owes it again", [await owes(c.id), (await getLaterPaidByInvoice([c.id])).get(id) ?? 0], [5000, 0]);
    must(await pay({ chequeNumber: "223" }));
    const second = await prisma.cheque.findFirstOrThrow({ where: { payment: { customerId: c.id }, number: "223" } });
    must(await setCheque(second.id, "CLEARED"));
    check("a second cheque against the same bill clears into the bank", [await owes(c.id), (await money()) - before], [0, 5000]);
  }

  heading("Goods coming back");
  {
    const { c, p } = await fresh();
    const id = await bill(c.id, p.id, 5);
    check("the customer's bill is offered on the return form", (await getReturnBills(c.id)).map((b) => b.id), [id]);
    const tooMany = await goBack(c.id, p.id, 50, { invoiceId: id, confirmMoreThanSold: true });
    check("50 back from a bill of 5 is refused, even confirmed", [tooMany.ok, await stock(p.id)], [false, 5]);
    must(await goBack(c.id, p.id, 2, { invoiceId: id }));
    check("2 of 5 come back", [await stock(p.id), await owes(c.id)], [7, 3000]);
    const four = await goBack(c.id, p.id, 4, { invoiceId: id });
    check("4 more is refused: only 3 are left", [four.ok, four.error?.includes("2 pcs already returned")], [false, true]);
    const two = await Promise.all([goBack(c.id, p.id, 3, { invoiceId: id }), goBack(c.id, p.id, 3, { invoiceId: id })]);
    check("two people returning the last 3 at once: one can", [two.filter((r) => r.ok).length, await stock(p.id)], [1, 10]);
    const v = await voidBill(id);
    check("a bill with returns can't be voided", [v.ok, v.error?.includes("has return"), await stock(p.id)], [false, true, 10]);
  }
  {
    const { c, p } = await fresh();
    const id = await bill(c.id, p.id, 5);
    const loose = await goBack(c.id, p.id, 50);
    check("without a bill, more than was ever sold asks first", [loose.ok, Boolean(loose.moreThanSold), await stock(p.id)], [false, true, 5]);
    must(await goBack(c.id, p.id, 2));
    const v = await voidBill(id);
    check("goods returned without naming the bill also stop its void", [v.ok, v.error?.includes("already came back"), await stock(p.id)], [false, true, 7]);
    const other = await bill(c.id, p.id, 4);
    must(await voidBill(other));
    check("another bill that wasn't returned can be voided", await stock(p.id), 7);
    const older = await fresh();
    must(await goBack(older.c.id, older.p.id, 1, { confirmMoreThanSold: true }));
    check("goods from before this software come back when confirmed", await stock(older.p.id), 11);
    const later = await bill(older.c.id, older.p.id, 3);
    check("  and don't stop a later bill's void", [(await voidBill(later)).ok, await stock(older.p.id)], [true, 11]);
  }
  {
    const { c, p } = await fresh();
    const id = await bill(c.id, p.id, 5);
    must(await voidBill(id));
    check("a return against a voided bill is refused", [(await goBack(c.id, p.id, 2, { invoiceId: id })).ok, await stock(p.id), await owes(c.id)], [false, 10, 0]);
  }

  heading("Quotations, advances and added stock");
  {
    const { c, p } = await fresh();
    must(await saveQuotation({ customerId: c.id, items: [{ productId: p.id, qty: 2, rateRs: 1000 }] }));
    const q = await prisma.quotation.findFirstOrThrow({ where: { customerId: c.id } });
    must(await voidBill(await bill(c.id, p.id, 2, [], { quotationId: q.id })));
    check("voiding its bill opens the quotation again", (await prisma.quotation.findUniqueOrThrow({ where: { id: q.id } })).status, "OPEN");
    await bill(c.id, p.id, 2, [], { quotationId: q.id });
    check("  and it can be billed again", (await prisma.quotation.findUniqueOrThrow({ where: { id: q.id } })).status, "ACCEPTED");
  }
  {
    const { c, p } = await fresh();
    await prisma.customer.update({ where: { id: c.id }, data: { openingBalancePaisa: -300_000 } });
    const id = await bill(c.id, p.id, 5);
    check("an advance of 3,000 shows settled on the bill", [(await getLaterPaidByInvoice([c.id])).get(id) ?? 0, await owes(c.id)], [300_000, 2000]);
  }
  {
    const { c, p } = await fresh();
    must(await recordMovement(fd({ productId: p.id, kind: "ADD_STOCK", qty: "10" })));
    await bill(c.id, p.id, 17);
    const all = await recordMovement(fd({ productId: p.id, kind: "ADD_STOCK", qty: "-10" }));
    check("added 10 but only 3 are left: taking back 10 is refused", [all.ok, all.error?.includes("Only 3 pcs is left here"), await stock(p.id)], [false, true, 3]);
    check("taking back the 3 works", [(await recordMovement(fd({ productId: p.id, kind: "ADD_STOCK", qty: "-3" }))).ok, await stock(p.id)], [true, 0]);
  }

  heading("Two people saving the same bill at once (5 rounds)");
  let editsRight = 0;
  let voidsRight = 0;
  for (let i = 0; i < 5; i++) {
    const { c, p } = await fresh();
    const matches = async (id: string, start: number) => {
      const b = await prisma.invoice.findUniqueOrThrow({ where: { id }, include: { items: true, payments: true } });
      const live = b.status !== "VOIDED";
      const sold = live ? b.items.reduce((s, x) => s + x.qtyMilli, 0) / 1000 : 0;
      const paid = live ? b.payments.reduce((s, x) => s + x.amountPaisa, 0) / 100 : 0;
      return b.items.length === 1 && (await stock(p.id)) === 10 - sold && (await money()) - start === paid;
    };
    const s1 = await money();
    const a = await bill(c.id, p.id, 5, cash(5000));
    await Promise.all([edit(a, c.id, p.id, 4, cash(4000)), edit(a, c.id, p.id, 3, cash(3000))]);
    if (await matches(a, s1)) editsRight++;
    must(await voidBill(a));
    const s2 = await money();
    const b = await bill(c.id, p.id, 5, cash(5000));
    const r = await Promise.all([voidBill(b), edit(b, c.id, p.id, 4, cash(4000))]);
    const ended = (await prisma.invoice.findUniqueOrThrow({ where: { id: b } })).status;
    if (r[0].ok && ended === "VOIDED" && (await matches(b, s2))) voidsRight++;
  }
  check("two edits: stock and cash match the bill every time", editsRight, 5);
  check("an edit and a void: the bill ends voided, stock and cash are back", voidsRight, 5);
} catch (e) {
  failures++;
  console.log("  FAIL  stopped early —", e);
} finally {
  const mine = { customer: { name: { startsWith: TAG } } };
  await prisma.stockMovement.deleteMany({ where: { product: { code: { startsWith: TAG } } } });
  await prisma.moneyMovement.deleteMany({ where: { id: { notIn: oldMoney } } });
  await prisma.creditNote.deleteMany({ where: mine });
  await prisma.payment.deleteMany({ where: mine });
  await prisma.quotation.deleteMany({ where: mine });
  await prisma.invoice.deleteMany({ where: mine });
  await prisma.cheque.deleteMany({ where: { partyName: { startsWith: TAG } } });
  await prisma.customerProductPrice.deleteMany({ where: mine });
  await prisma.customer.deleteMany({ where: { name: { startsWith: TAG } } });
  await prisma.product.deleteMany({ where: { code: { startsWith: TAG } } });
  await prisma.auditLog.deleteMany({ where: { userId: user.id } });
  await prisma.user.delete({ where: { id: user.id } });
  await prisma.$disconnect();
}
console.log(failures ? `\n${failures} check(s) FAILED.` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
