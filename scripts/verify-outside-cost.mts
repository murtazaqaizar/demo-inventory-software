/**
 * "I paid for this item now" on a custom bill item: the cost leaves the chosen
 * Cash or Bank account with the bill, follows every edit, and comes back on a void.
 *
 *   npm run verify:outside-cost
 *
 * Runs the real server actions, so it writes its own records and removes them at
 * the end. LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:outside-cost only runs against a local database. Set TEST_DATABASE_URL to one.");
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.DIRECT_URL = url;
process.env.AUTH_SECRET ??= randomBytes(24).toString("hex");

const { prisma } = await import("../src/lib/prisma.js");
const { runWithMcpActor } = await import("../src/lib/mcp/context.js");
const { createInvoice, editInvoice, voidInvoice } = await import("../src/app/(app)/billing/actions.js");
const { saveQuotation } = await import("../src/app/(app)/quotations/actions.js");
const { getIncomeStatement } = await import("../src/lib/reports.js");
const { getAccountBalances } = await import("../src/lib/money-accounts.js");
const { getBalanceSheet } = await import("../src/lib/balance-sheet.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
const heading = (t: string) => console.log(`\n${t}`);

// Outside a web request Next's page refresh throws, after the save has finished.
const realError = console.error;
console.error = (...a: unknown[]) => {
  if (!a.some((x) => String(x).includes("static generation store missing"))) realError(...a);
};

const TAG = `ZZOUT${randomBytes(3).toString("hex")}`;
let userId = "";

try {
  const user = await prisma.user.create({ data: { name: TAG, username: TAG.toLowerCase(), passwordHash: "x", role: "OWNER", mcpEnabled: true } });
  userId = user.id;
  const actor = { id: user.id, name: user.name, username: user.username, role: user.role } as unknown as Parameters<typeof runWithMcpActor>[0];
  const as = <T,>(fn: () => Promise<T>) => runWithMcpActor(actor, fn) as Promise<T>;
  const unexplainedBefore = (await getBalanceSheet()).unexplainedPaisa;
  const customer = await prisma.customer.create({ data: { name: TAG } });
  const cash = await prisma.moneyAccount.create({ data: { name: `${TAG} cash`, kind: "CASH" } });
  const bank = await prisma.moneyAccount.create({ data: { name: `${TAG} bank`, kind: "BANK" } });
  const mine = [cash.id, bank.id];

  type Item = Record<string, unknown>;
  const board = (over: Item = {}): Item => ({ description: "Extension board", qty: 2, rateRs: 950, costRs: 800, ...over });
  const bill = (items: Item[], over: Item = {}) => ({ customerId: customer.id, items, payments: [], confirmBelowCost: true, confirmOverLimit: true, ...over });
  const latest = () => prisma.invoice.findFirstOrThrow({ where: { customerId: customer.id }, orderBy: { number: "desc" }, include: { items: true } });
  const make = async (items: Item[], over: Item = {}) => {
    await as(() => createInvoice(bill(items, over)));
    return latest();
  };
  const edit = (id: string, items: Item[], over: Item = {}) => as(() => editInvoice({ ...bill(items, over), invoiceId: id }));
  const rowsOf = (invoiceId: string) => prisma.moneyMovement.findMany({ where: { invoiceId }, orderBy: { id: "asc" } });
  const net = async (invoiceId: string) => {
    const rows = await rowsOf(invoiceId);
    return mine.map((a) => rows.filter((r) => r.accountId === a).reduce((s, r) => s + r.amountPaisa, 0));
  };
  const countAll = () => prisma.moneyMovement.count({ where: { accountId: { in: mine } } });
  const bills = () => prisma.invoice.count({ where: { customerId: customer.id } });
  const voidBill = (id: string) => {
    const fd = new FormData();
    fd.set("invoiceId", id);
    fd.set("reason", TAG);
    return as(() => voidInvoice(fd));
  };
  const EVER = [new Date(2000, 0, 1), new Date(2100, 0, 1)] as const;
  const profit = async () => (await getIncomeStatement(...EVER)).statement.netPaisa;

  heading("Not ticked: as before");
  const p0 = await profit();
  const plain = await make([board()]);
  check("no money moves", (await rowsOf(plain.id)).length, 0);
  const plainProfit = (await profit()) - p0;
  check("profit still counts the cost (2 × (950 − 800))", plainProfit, 30_000);

  heading("Ticked");
  const p1 = await profit();
  const a = await make([board({ costPaidFromId: cash.id })]);
  const first = await rowsOf(a.id);
  check("2 × Rs 800 leaves Cash, once", first.map((r) => [r.accountId === cash.id, r.type, r.amountPaisa]), [[true, "PURCHASE_PAYMENT", -160_000]]);
  check("the entry names the bill and the item", first[0]?.note, `Bill #${a.number}: bought Extension board from outside`);
  check("profit is the same as when not ticked (not counted twice)", (await profit()) - p1, plainProfit);
  check("the Cash & Bank balance shows it", (await getAccountBalances()).find((x) => x.id === cash.id)?.balancePaisa, -160_000);
  const mixed = await make([board({ costPaidFromId: cash.id }), board({ description: "Cable", qty: 3, costRs: 12.34, costPaidFromId: bank.id }), board({ description: "Free on credit" })]);
  check("each item from its own account, unticked ones left alone", await net(mixed.id), [-160_000, -3_702]);
  const back = await make([board({ costPaidFromId: bank.id })], { date: "2026-12-20" });
  check("a bill for an earlier day takes the money on that day", (await rowsOf(back.id))[0]?.date.toISOString().slice(0, 10), "2026-12-20");

  heading("Refused, with nothing saved");
  {
    const before = [await bills(), await countAll()];
    const r1 = await as(() => createInvoice(bill([board({ costRs: undefined, costPaidFromId: cash.id })])));
    check("ticked without a cost", !r1.ok && r1.error, 'Extension board: enter your cost, or untick "I paid for this item now".');
    const r2 = await as(() => createInvoice(bill([board({ costPaidFromId: "gone" })])));
    check("an account that does not exist", !r2.ok && r2.error?.includes("Refresh the page"), true);
    const r3 = await as(() => createInvoice(bill([board({ costPaidFromId: cash.id })], { isOld: true, recordOnly: true })));
    check("a record-only old bill", !r3.ok && r3.error?.includes("moves no money"), true);
    check("no bill and no money entry was left behind", [await bills(), await countAll()], before);
  }

  heading("Editing the bill");
  await edit(a.id, [board({ rateRs: 1000, costPaidFromId: cash.id })]);
  check("changing only the selling rate adds nothing to the cash book", (await rowsOf(a.id)).length, 1);
  await edit(a.id, [board({ qty: 3, costPaidFromId: cash.id })]);
  check("3 instead of 2: Rs 2,400 out in total", await net(a.id), [-240_000, 0]);
  await edit(a.id, [board({ qty: 3, costPaidFromId: bank.id })]);
  check("moved from Cash to Bank", await net(a.id), [0, -240_000]);
  await edit(a.id, [board({ qty: 3 })]);
  check("unticked: all of it is back", await net(a.id), [0, 0]);
  await edit(a.id, [board({ qty: 1, costPaidFromId: cash.id })]);
  check("ticked again: Rs 800 out", await net(a.id), [-80_000, 0]);
  await edit(a.id, [board({ qty: 1, costPaidFromId: cash.id })], { date: "2026-12-15" });
  const byDay = new Map<string, number>();
  for (const r of await rowsOf(a.id)) byDay.set(r.date.toISOString().slice(0, 10), (byDay.get(r.date.toISOString().slice(0, 10)) ?? 0) + r.amountPaisa);
  check("bill moved to another day: the money moves with it", [...byDay].filter(([, v]) => v !== 0), [["2026-12-15", -80_000]]);

  heading("Voiding the bill");
  await Promise.all([1, 2, 3].map(() => voidBill(mixed.id)));
  check("three voids at once put it back once, to the same accounts", await net(mixed.id), [0, 0]);
  check("with one reversing entry per account", (await rowsOf(mixed.id)).filter((r) => r.type === "VOID_REVERSAL").length, 2);

  heading("Quotations");
  await as(() => saveQuotation({ customerId: customer.id, items: [board({ costPaidFromId: cash.id })], payments: [], confirmBelowCost: true }));
  check("a quotation is saved and moves no money", [await prisma.quotation.count({ where: { customerId: customer.id } }), (await net(a.id))[0]], [1, (await prisma.moneyMovement.aggregate({ where: { accountId: cash.id }, _sum: { amountPaisa: true } }))._sum.amountPaisa]);

  heading("Re-issue, hidden accounts and the balance sheet");
  {
    const old = await make([board({ costPaidFromId: cash.id })]);
    const next = await make([board({ qty: 4, costPaidFromId: bank.id })], { replacesInvoiceId: old.id });
    check("a re-issued bill gives back the old money and takes the new", [await net(old.id), await net(next.id)], [[0, 0], [0, -320_000]]);
    await prisma.moneyAccount.update({ where: { id: bank.id }, data: { active: false } });
    const hidden = await as(() => createInvoice(bill([board({ costPaidFromId: bank.id })])));
    check("a hidden account is refused", !hidden.ok && hidden.error?.includes("is hidden"), true);
    const kept = await edit(next.id, [board({ qty: 4, rateRs: 990, costPaidFromId: bank.id })]);
    check("but an old bill that used it can still change its rate", [kept.ok || kept.error?.startsWith("Something went wrong"), (await latest()).items[0]?.ratePaisa, await net(next.id)], [true, 99_000, [0, -320_000]]);
    check("the balance sheet still explains every rupee", (await getBalanceSheet()).unexplainedPaisa, unexplainedBefore);
  }
} finally {
  const inv = (await prisma.invoice.findMany({ where: { customer: { name: TAG } }, select: { id: true } })).map((x) => x.id);
  await prisma.moneyMovement.deleteMany({ where: { OR: [{ invoiceId: { in: inv } }, { account: { name: { startsWith: TAG } } }] } });
  await prisma.quotation.deleteMany({ where: { customer: { name: TAG } } });
  await prisma.invoice.deleteMany({ where: { id: { in: inv } } });
  await prisma.customer.deleteMany({ where: { name: TAG } });
  await prisma.moneyAccount.deleteMany({ where: { name: { startsWith: TAG } } });
  if (userId) {
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId }, { entityId: userId }] } });
    await prisma.user.delete({ where: { id: userId } });
  }
  check("no test records left behind", (await prisma.customer.count({ where: { name: TAG } })) + (await prisma.moneyAccount.count({ where: { name: { startsWith: TAG } } })), 0);
  await prisma.$disconnect();
}

console.log(failures ? `\n${failures} check(s) FAILED.` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
