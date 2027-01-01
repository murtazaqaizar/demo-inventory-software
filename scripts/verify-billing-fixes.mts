/**
 * Billing mistakes found in the December 2026 check can't happen again: goods or
 * money counted twice when a bill is edited, moved or re-issued, two people saving
 * over each other, and wrong last prices, costs, page lists and old-bill imports.
 *
 *   npm run verify:billing-fixes
 *
 * Runs the real save actions. Writes its own records and removes them at the end.
 * LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { createRequire, registerHooks } from "node:module";

process.env.TZ = "Asia/Karachi"; // the shop's time, as the server sets it
const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:billing-fixes only runs against a local database. Set TEST_DATABASE_URL to one.");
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
const { createInvoice, editInvoice, voidInvoice, getLastPrice } = await import("../src/app/(app)/billing/actions.js");
const { runBillImport, checkBillUndoAction, undoBillImportAction } = await import("../src/app/(app)/billing/import/actions.js");
const { createReturn } = await import("../src/app/(app)/returns/actions.js");
const { recordMovement } = await import("../src/app/(app)/products/actions.js");
const { recordCustomerPayment } = await import("../src/app/(app)/customers/actions.js");
const { saveQuotation, setQuotationRejected } = await import("../src/app/(app)/quotations/actions.js");
const { getCustomerBalance, getLaterPaidByInvoice } = await import("../src/lib/receivables.js");
const { default: BillingPage } = await import("../src/app/(app)/billing/page.js");
const { default: QuotationsPage } = await import("../src/app/(app)/quotations/page.js");
const { default: PrintPage } = await import("../src/app/(app)/billing/[id]/print/page.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
// One broken part must not hide the others.
async function part(title: string, run: () => Promise<void>) {
  console.log(title);
  try {
    await run();
  } catch (e) {
    failures++;
    console.log(`  FAIL  stopped: ${String(e).slice(0, 400)}`);
  }
}
const fd = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
type Result = { ok: boolean; error?: string; invoiceId?: string; quotationId?: string } & Record<string, unknown>;
const must = (r: unknown) => {
  if (!(r as Result).ok) throw new Error(`a step that should save was refused: ${JSON.stringify(r)}`);
  return r as Result;
};

const tag = `zz-bfix-${Date.now()}`;
const user = await prisma.user.create({ data: { name: tag, username: tag, passwordHash: "x", role: "OWNER" } });
signedIn.user = { id: user.id, name: user.name, username: user.username, role: "OWNER" };
const moneyBefore = (await prisma.moneyMovement.findMany({ select: { id: true } })).map((m) => m.id);
const cash = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "CASH" }, orderBy: { createdAt: "asc" } });
const foundWalkIn = await prisma.customer.findFirst({ where: { isCashCustomer: true } });
const walkIn = foundWalkIn ?? (await prisma.customer.create({ data: { name: `${tag} cash`, isCashCustomer: true } }));

let n = 0;
const newCustomer = (extra: object = {}) => prisma.customer.create({ data: { name: `${tag} customer ${++n}`, ...extra } });
// A customer and a product with 10 in stock that cost Rs 500.
async function fresh(extra: object = {}) {
  const c = await newCustomer(extra);
  const p = await prisma.product.create({ data: { code: `${tag}-${n}`, name: `${tag} item ${n}`, latestCostPaisa: 500_00 } });
  must(await recordMovement(fd({ productId: p.id, kind: "ADJUST", qty: "10" })));
  return { c: c.id, p: p.id, name: p.name };
}
const line = (productId: string, qty: number, rateRs = 1000, extra: object = {}) => ({ productId, qty, rateRs, ...extra });
const form = (customerId: string, p: string, qty: number, extra: object = {}) => ({ customerId, items: [line(p, qty)], ...extra });
const bill = async (customerId: string, p: string, qty: number, extra: object = {}) => must(await createInvoice(form(customerId, p, qty, extra))).invoiceId!;
const edit = async (invoiceId: string, input: object) => (await editInvoice({ ...input, invoiceId })) as Result;
const reissue = async (invoiceId: string, input: object) => (await createInvoice({ ...input, replacesInvoiceId: invoiceId })) as Result;
const pay = (customerId: string, invoiceId: string, rs: number) =>
  recordCustomerPayment(fd({ customerId, amountRs: String(rs), method: "CASH", [`bill_${invoiceId}`]: String(rs) })).then(must);
// A bill is edited on its own day and re-issued later, so make it two days old.
const age = (id: string, days = 2) => {
  const d = new Date(Date.now() - days * 86_400_000);
  return prisma.invoice.update({ where: { id }, data: { createdAt: d, date: d } });
};
const stock = async (productId: string) => ((await prisma.stockMovement.aggregate({ where: { productId }, _sum: { qtyMilli: true } }))._sum.qtyMilli ?? 0) / 1000;
const owes = async (customerId: string) => (await getCustomerBalance(customerId)) / 100;
const paidLater = async (customerId: string, ...ids: string[]) => {
  const m = await getLaterPaidByInvoice([customerId]);
  return ids.map((id) => (m.get(id) ?? 0) / 100);
};
const linked = async (invoiceId: string) => (await prisma.paymentAllocation.aggregate({ where: { invoiceId }, _sum: { amountPaisa: true } }))._sum.amountPaisa ?? 0;
const lastPrice = async (c: string, p: string) => (await getLastPrice(c, p))?.rateRs ?? null;
const inAccount = async (accountId: string) => ((await prisma.moneyMovement.aggregate({ where: { accountId }, _sum: { amountPaisa: true } }))._sum.amountPaisa ?? 0) / 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const today = ymd(new Date());
// Everything a page draws, as text, without starting a browser.
const drawn = (node: unknown): string => {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (Array.isArray(node)) return node.map(drawn).join("");
  if (typeof node !== "object") return String(node);
  const props = (node as { props?: Record<string, unknown> }).props ?? {};
  const href = typeof props.href === "string" ? `[${props.href}]` : "";
  return href + Object.entries(props).filter(([, v]) => typeof v === "object" || typeof v === "string").filter(([k]) => k !== "className" && k !== "href").map(([, v]) => drawn(v)).join("");
};

try {
  await part("A bill that goods came back on (BILL-1)", async () => {
    const { c, p } = await fresh();
    const other = await newCustomer();
    const id = await bill(c, p, 5);
    must(await createReturn({ customerId: c, invoiceId: id, refundMethod: "CREDIT_TO_ACCOUNT", items: [line(p, 3)] }));
    check("can't be lowered below what came back", (await edit(id, form(c, p, 2))).ok, false);
    check("can't be moved to another customer", (await edit(id, form(other.id, p, 5))).ok, false);
    check("can't be made record only", (await edit(id, form(c, p, 5, { isOld: true, recordOnly: true }))).ok, false);
    check("stock and balance stay right", [await stock(p), await owes(c), await owes(other.id)], [8, 2000, 0]);
    check("its rate can still be changed", (await edit(id, { customerId: c, items: [line(p, 5, 900)] })).ok, true);
    check("and it can go down to what came back", (await edit(id, form(c, p, 3))).ok, true);
    check("stock follows", await stock(p), 10);
    const l = await fresh();
    const only = await bill(l.c, l.p, 5);
    must(await createReturn({ customerId: l.c, refundMethod: "CREDIT_TO_ACCOUNT", items: [line(l.p, 5)] }));
    check("the same for a return saved without naming the bill", [(await edit(only, form(l.c, l.p, 1))).ok, await stock(l.p)], [false, 10]);
    const more = await bill(l.c, l.p, 4);
    check("goods the return didn't touch can be taken off", [(await edit(more, form(l.c, l.p, 1))).ok, await stock(l.p)], [true, 9]);
  });

  await part("A paid bill moved to another customer (BILL-2)", async () => {
    const { c, p } = await fresh();
    const other = await newCustomer();
    const id = await bill(c, p, 5);
    await pay(c, id, 5000);
    check("it can be moved", (await edit(id, form(other.id, p, 5))).ok, true);
    check("the money stays the first customer's advance", [await owes(c), await owes(other.id)], [-5000, 5000]);
    check("and no longer pays the bill", [await linked(id), await paidLater(other.id, id)], [0, [0]]);
    check("the first customer's last price goes with the bill", [await lastPrice(c, p), await lastPrice(other.id, p)], [null, 1000]);
  });

  await part("Re-issuing a bill (BILL-3, 9, 10, 11)", async () => {
    const a = await fresh();
    const first = await bill(a.c, a.p, 10);
    await age(first);
    check("its own goods count as in stock", (await reissue(first, form(a.c, a.p, 10))).ok, true);
    check("and stock ends at zero", await stock(a.p), 0);

    const b = await fresh({ creditLimitPaisa: 6_000_00 });
    const limited = await bill(b.c, b.p, 5);
    await age(limited);
    check("the old bill is not counted on top of the credit limit", (await reissue(limited, form(b.c, b.p, 4))).ok, true);
    const above = await createInvoice(form(b.c, b.p, 3));
    check("going over the limit still asks", [above.ok, "creditWarning" in above && Boolean(above.creditWarning)], [false, true]);

    const d = await fresh();
    const cheap = await bill(d.c, d.p, 2);
    await age(cheap);
    await prisma.product.update({ where: { id: d.p }, data: { latestCostPaisa: 800_00 } });
    const again = must(await reissue(cheap, form(d.c, d.p, 2))).invoiceId!;
    const costOf = async (invoiceId: string) => (await prisma.invoiceItem.findFirstOrThrow({ where: { invoiceId } })).unitCostPaisa / 100;
    check("goods keep the cost they were sold at", await costOf(again), 500);
    must(await edit(again, form(d.c, d.p, 3)));
    check("and keep it through an edit", await costOf(again), 500);
    check("a new bill uses today's cost", await costOf(await bill(d.c, d.p, 1)), 800);

    const e = await fresh();
    const older = await bill(e.c, e.p, 2);
    const paid = await bill(e.c, e.p, 3);
    await pay(e.c, paid, 3000);
    await age(paid);
    const next = must(await reissue(paid, form(e.c, e.p, 3))).invoiceId!;
    check("the payment received against it moves to the new bill", await paidLater(e.c, older, next), [0, 3000]);
    await age(next);
    const small = must(await reissue(next, form(e.c, e.p, 2))).invoiceId!;
    check("only as much as the new bill owes", [await linked(small), await owes(e.c)], [2000_00, 1000]);
  });

  await part("A bill moved to a customer near the credit limit (BILL-11)", async () => {
    const { c, p } = await fresh();
    const near = await newCustomer({ creditLimitPaisa: 5_000_00, openingBalancePaisa: 4_000_00 });
    const id = await bill(c, p, 5);
    const r = await edit(id, form(near.id, p, 5));
    check("asks first", [r.ok, Boolean(r.creditWarning)], [false, true]);
  });

  await part("Two people on one quotation (BILL-4, 5)", async () => {
    // The quotation is held while the saves start, so they meet in this order.
    const inOrder = async (id: string, ...saves: (() => Promise<unknown>)[]) => {
      const started: Promise<unknown>[] = [];
      await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "Quotation" WHERE "id" = ${id} FOR UPDATE`;
          for (const save of saves) {
            started.push(save());
            await sleep(700);
          }
        },
        { timeout: 20_000 }
      );
      return (await Promise.all(started)).map((r) => (r as Result).ok);
    };
    const quote = async (c: string, p: string) => must(await saveQuotation(form(c, p, 2))).quotationId!;
    const a = await fresh();
    const q1 = await quote(a.c, a.p);
    check("billed, then rejected: the reject is refused", await inOrder(q1, () => createInvoice(form(a.c, a.p, 2, { quotationId: q1 })), () => setQuotationRejected(q1, true)), [true, false]);
    const row = await prisma.quotation.findUniqueOrThrow({ where: { id: q1 } });
    check("it stays accepted with its bill", [row.status, Boolean(row.invoiceId)], ["ACCEPTED", true]);
    const b = await fresh();
    const q2 = await quote(b.c, b.p);
    check("billed, then edited: the edit is refused", await inOrder(q2, () => createInvoice(form(b.c, b.p, 2, { quotationId: q2 })), () => saveQuotation({ ...form(b.c, b.p, 7), quotationId: q2 })), [true, false]);
    const q3 = await quote(b.c, b.p);
    await inOrder(q3, () => saveQuotation({ ...form(b.c, b.p, 3), quotationId: q3 }), () => saveQuotation({ ...form(b.c, b.p, 4), quotationId: q3 }));
    check("two edits don't double its lines", await prisma.quotationItem.count({ where: { quotationId: q3 } }), 1);
    check("reject and reopen still work", [(await setQuotationRejected(q3, true)).ok, (await setQuotationRejected(q3, false)).ok], [true, true]);
  });

  await part("Another customer's quotation (AIT-10)", async () => {
    const { c, p } = await fresh();
    const other = await newCustomer();
    const quotationId = must(await saveQuotation(form(c, p, 2))).quotationId!;
    const r = (await createInvoice(form(other.id, p, 2, { quotationId }))) as Result;
    check("asks first and saves nothing", [r.ok, Boolean(r.quoteWarning), Boolean(r.error), await stock(p)], [false, true, true, 10]);
    check("a yes saves it", (await createInvoice(form(other.id, p, 2, { quotationId, confirmQuoteCustomer: true }))).ok, true);
  });

  await part("Two bills for one website order at once (A1)", async () => {
    const { c, p } = await fresh();
    const ref = `ABS-2099-${String(Date.now()).slice(-6)}`;
    let pair: Promise<unknown[]>;
    await prisma.$transaction(
      async (tx) => {
        // Hold the product so both are past the first check before either saves.
        await tx.$queryRaw`SELECT 1 FROM "Product" WHERE "id" = ${p} FOR UPDATE`;
        pair = Promise.all([1, 2].map(() => createInvoice(form(c, p, 1, { websiteRef: ref }))));
        await sleep(1500);
      },
      { timeout: 20_000 }
    );
    const results = (await pair!) as Result[];
    check("one saves, the other is asked", [results.filter((r) => r.ok).length, results.filter((r) => r.websiteWarning).length], [1, 1]);
    check("one bill for the order", await prisma.invoice.count({ where: { websiteRef: ref } }), 1);
    check("a yes still saves a second one", (await createInvoice(form(c, p, 1, { websiteRef: ref, confirmWebsite: true }))).ok, true);
  });

  await part("The last price (BILL-8, A14)", async () => {
    const { c, p } = await fresh();
    await bill(c, p, 1);
    const typo = must(await createInvoice({ customerId: c, items: [line(p, 1, 10)], confirmBelowCost: true })).invoiceId!;
    check("is the newest bill's", await lastPrice(c, p), 10);
    must(await voidInvoice(fd({ invoiceId: typo, reason: "typo" })));
    check("goes back when that bill is voided", await lastPrice(c, p), 1000);
    must(await createInvoice({ customerId: c, date: ymd(new Date(Date.now() - 20 * 86_400_000)), items: [line(p, 1, 700)] }));
    check("isn't replaced by a bill for an earlier day", await lastPrice(c, p), 1000);
    const guards = createRequire(import.meta.url)("./safety-guards-stub.cjs") as Record<string, unknown>;
    const asOwner = guards.requireUserApi;
    const as = (permissions: string[]) => (guards.requireUserApi = async () => ({ ...signedIn.user, role: "STAFF", access: { role: "STAFF", permissions } }));
    try {
      as(["products"]);
      const without = await lastPrice(c, p);
      as(["quotations"]);
      check("needs Billing or Quotations", [without, await lastPrice(c, p)], [null, 1000]);
    } finally {
      guards.requireUserApi = asOwner;
    }
  });

  await part("Saving a bill again with only a note added (BILL-15, 16)", async () => {
    const { c, p } = await fresh();
    const cashPaid = [{ method: "CASH", amountRs: 2000, accountId: cash.id }];
    const id = await bill(c, p, 2, { payments: cashPaid, date: today });
    const before = await prisma.invoice.findUniqueOrThrow({ where: { id } });
    const rows = await prisma.moneyMovement.count();
    must(await edit(id, form(c, p, 2, { payments: cashPaid, date: today, notes: "n" })));
    check("writes no cash book rows", (await prisma.moneyMovement.count()) - rows, 0);
    check("keeps the bill's time", (await prisma.invoice.findUniqueOrThrow({ where: { id } })).date.getTime(), before.date.getTime());

    const wallet = await prisma.moneyAccount.create({ data: { name: `${tag} wallet`, kind: "BANK" } });
    const payments = [{ method: "ONLINE", amountRs: 2000, accountId: wallet.id }];
    const online = await bill(c, p, 2, { payments });
    await prisma.moneyAccount.update({ where: { id: wallet.id }, data: { active: false } });
    check("saves even if its account was hidden since", (await edit(online, form(c, p, 2, { payments, date: today, notes: "n" }))).ok, true);
    check("and leaves that account alone", await prisma.moneyMovement.count({ where: { accountId: wallet.id } }), 1);
  });

  await part("A color taken off the product since (R12)", async () => {
    const color = await prisma.color.create({ data: { name: `${tag} blue`, hex: "#0000ff" } });
    const { c, p } = await fresh();
    const offer = () => prisma.productColor.create({ data: { productId: p, colorId: color.id } });
    const offered = () => prisma.productColor.count({ where: { productId: p, colorId: color.id } });
    await offer();
    must(await recordMovement(fd({ productId: p, kind: "ADJUST", qty: "4", colorId: color.id })));
    const sell = async () => must(await createInvoice({ customerId: c, items: [line(p, 4, 1000, { colorId: color.id })] })).invoiceId!;
    const first = await sell();
    await prisma.productColor.deleteMany({ where: { productId: p } });
    must(await voidInvoice(fd({ invoiceId: first, reason: "x" })));
    check("comes back with the goods of a voided bill", await offered(), 1);
    const second = await sell();
    await prisma.productColor.deleteMany({ where: { productId: p } });
    must(await edit(second, { customerId: c, items: [{ description: `${tag} other`, qty: 1, rateRs: 100, costRs: 1 }] }));
    check("and with goods taken off a bill", await offered(), 1);
  });

  const H = ["old_bill_no", "date", "customer", "item", "qty", "rate_rs", "paid_rs", "paid_by", "record_only"];
  const sheet = (...rows: string[][]) => ({ headers: H, rows: rows.map((r, i) => ({ line: i + 2, cells: H.map((_, k) => r[k] ?? "") })) });
  const row = (no: string, customer: string, paid = "", by = "", record = "", date = "15/03/2026") => [`${tag}-${no}`, date, customer, `${tag} rod`, "5", "100", paid, by, record];

  await part("The same old-bill file by two people at once (BILL-6)", async () => {
    const s = sheet(row("1", `${tag} imported`));
    let both: Promise<unknown[]>;
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE "BillImport" IN SHARE MODE`;
        both = Promise.all([runBillImport(s, `${tag}.xlsx`), runBillImport(s, `${tag}.xlsx`)]);
        await sleep(1500);
      },
      { timeout: 20_000 }
    );
    check("only one is saved", ((await both!) as Result[]).filter((r) => r.ok).length, 1);
    check("one bill, one customer", [await prisma.invoice.count({ where: { oldBillNo: `${tag}-1` } }), await prisma.customer.count({ where: { name: `${tag} imported` } })], [1, 1]);
  });

  await part("Old bills from a file (BILL-7, 13, 14)", async () => {
    const unpaid = (await runBillImport(sheet(row("2", walkIn.name)), `${tag}.xlsx`)) as Result;
    check("an unpaid walk-in bill is not brought in", await prisma.invoice.count({ where: { oldBillNo: `${tag}-2` } }), 0);
    check("and the message says why", /walk-in/.test(JSON.stringify(unpaid)), true);
    must(await runBillImport(sheet(row("3", walkIn.name, "500", "cash"), row("4", walkIn.name, "", "", "yes")), `${tag}.xlsx`, true));
    check("a paid one and a record-only one are", await prisma.invoice.count({ where: { oldBillNo: { in: [`${tag}-3`, `${tag}-4`] } } }), 2);

    const drawer = await prisma.moneyAccount.create({ data: { name: `${tag} drawer`, kind: "CASH", active: false } });
    await prisma.moneyAccount.update({ where: { id: cash.id }, data: { name: cash.name } }); // as renaming it does
    const start = await inAccount(cash.id);
    must(await runBillImport(sheet(row("5", `${tag} imported 5`, "500", "cash")), `${tag}.xlsx`, true));
    check("its cash goes into the main cash account", [(await inAccount(cash.id)) - start, await inAccount(drawer.id)], [500, 0]);
    const five = await prisma.invoice.findFirstOrThrow({ where: { oldBillNo: `${tag}-5` }, include: { payments: true } });
    check("which the payment remembers", five.payments.map((x) => x.accountId), [cash.id]);
    must(await voidInvoice(fd({ invoiceId: five.id, reason: "x" })));
    check("so a void takes it out of the same one", [(await inAccount(cash.id)) - start, await inAccount(drawer.id)], [0, 0]);

    const done = (await runBillImport(sheet(row("6", `${tag} imported 6`)), `${tag}.xlsx`)) as unknown as { result: { importId: string } };
    const six = await prisma.invoice.findFirstOrThrow({ where: { oldBillNo: `${tag}-6` } });
    await pay(six.customerId, six.id, 300);
    check("undo says money received later stays as an advance", /300.*advance/.test(JSON.stringify(await checkBillUndoAction(done.result.importId))), true);
    must(await undoBillImportAction(done.result.importId));
    check("and it does", await owes(six.customerId), -300);
  });

  await part("Old-bill money the opening balance may already hold", async () => {
    // Opening balances older than any real one, so these are what the question is about.
    const bank = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "BANK" }, orderBy: { createdAt: "asc" } });
    const opening = (accountId: string) =>
      prisma.moneyMovement.create({ data: { accountId, type: "ADJUST", amountPaisa: 7_000_00, note: `${tag} opening`, date: new Date("2015-06-15T07:00:00Z") } });
    const openings = [await opening(cash.id), await opening(bank.id)];
    const who = `${tag} imported 7`;
    const run = async (rows: string[][], yes?: boolean) => (await runBillImport(sheet(...rows), `${tag}.xlsx`, yes)) as Result;
    const saved = (...nos: string[]) => prisma.invoice.count({ where: { oldBillNo: { in: nos.map((no) => `${tag}-${no}`) } } });
    const start = [await inAccount(cash.id), await inAccount(bank.id)];
    const moved = async () => [(await inAccount(cash.id)) - start[0], (await inAccount(bank.id)) - start[1]];
    const file = [
      row("7", who, "300", "cash", "", "10/06/2015"),
      row("8", who, "200", "cash", "", "11/06/2015"),
      row("9", who, "50", "cash", "", "20/06/2015"),
      row("10", who, "70", "online", "", "12/06/2015"),
      row("11", who, "", "", "", "12/06/2015"),
    ];
    try {
      const asked = await run(file);
      const text = String(asked.oldMoney ?? "");
      check("a file with such money asks first", [asked.ok, Boolean(asked.oldMoney), /Nothing was saved/.test(asked.error ?? "")], [false, true, true]);
      check("naming each account and its total", [text.includes(cash.name), /2 paid bills[^.]*\.[^.]*500/.test(text), text.includes(bank.name), /1 paid bill [^.]*\.[^.]*70/.test(text)], [true, true, true, true]);
      check("nothing was saved by asking", [await saved("7", "8", "9", "10", "11"), await prisma.customer.count({ where: { name: who } }), await moved()], [0, 0, [0, 0]]);
      check("after a yes it saves", [(await run(file, true)).ok, await saved("7", "8", "9", "10", "11"), await moved()], [true, 5, [550, 70]]);
      check("no question when nothing was paid", (await run([row("12", who, "", "", "", "10/06/2015"), row("13", who, "", "", "yes", "10/06/2015")])).ok, true);
      check("no question for bills dated after the opening balance", (await run([row("14", who, "100", "cash", "", "20/06/2015")])).ok, true);
    } finally {
      await prisma.moneyMovement.deleteMany({ where: { id: { in: openings.map((o) => o.id) } } });
    }
  });

  await part("Lists and print (BILL-18, 19, R13, R17)", async () => {
    const list = async (q: Record<string, string>) => drawn(await BillingPage({ searchParams: Promise.resolve(q) }));
    const opens = async (run: () => Promise<unknown>) => run().then(() => true, () => false);
    check("a phone number can be searched", [await opens(() => list({ q: "03001234567" })), await opens(() => QuotationsPage({ searchParams: Promise.resolve({ q: "03001234567" }) }))], [true, true]);

    const c = await newCustomer();
    const date = new Date("2026-03-15T07:00:00Z");
    await prisma.invoice.createMany({ data: Array.from({ length: 200 }, () => ({ customerId: c.id, date, isOld: true })) });
    const ids = (await prisma.invoice.findMany({ where: { customerId: c.id }, select: { id: true } })).map((i) => i.id);
    for (const group of ["date", "cust"]) {
      const pages: string[] = [];
      for (let page = 1; page <= 8; page++) pages.push(await list({ q: c.name, group, page: String(page) }));
      check(`200 bills of one date each show on one page (by ${group})`, ids.filter((id) => pages.filter((t) => t.includes(`/billing/${id}`)).length === 1).length, 200);
      if (group === "cust") check("the group total says it is this page's", pages[0].includes("on this page"), true);
    }

    const { c: v, p } = await fresh();
    const id = await bill(v, p, 2);
    // The WhatsApp message beside the print names the balance, as the sheet does.
    const owing = async () => /balance(%20| )*Rs/i.test(drawn(await PrintPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never)));
    const standing = await owing();
    must(await voidInvoice(fd({ invoiceId: id, reason: "x" })));
    check("a bill prints its balance, a voided one prints none", [standing, await owing()], [true, false]);
  });
} finally {
  const customers = (await prisma.customer.findMany({ where: { name: { startsWith: tag } }, select: { id: true } })).map((c) => c.id);
  const products = (await prisma.product.findMany({ where: { code: { startsWith: tag } }, select: { id: true } })).map((p) => p.id);
  const bills = await prisma.invoice.findMany({ where: { OR: [{ customerId: { in: customers } }, { oldBillNo: { startsWith: tag } }] }, select: { id: true, number: true } });
  const billIds = bills.map((b) => b.id);
  const notes = await prisma.creditNote.findMany({ where: { customerId: { in: customers } }, select: { id: true } });
  const accounts = (await prisma.moneyAccount.findMany({ where: { name: { startsWith: tag } }, select: { id: true } })).map((a) => a.id);
  // This run's money rows: written since the start, and naming its records.
  const mine = (await prisma.moneyMovement.findMany({ where: { id: { notIn: moneyBefore } }, select: { id: true, note: true, accountId: true } })).filter(
    (m) => accounts.includes(m.accountId) || m.note?.includes(tag) || bills.some((b) => new RegExp(`#${b.number}\\b`).test(m.note ?? ""))
  );
  await prisma.moneyMovement.deleteMany({ where: { id: { in: mine.map((m) => m.id) } } });
  await prisma.creditNote.deleteMany({ where: { id: { in: notes.map((x) => x.id) } } });
  await prisma.stockMovement.deleteMany({ where: { productId: { in: products } } });
  await prisma.quotation.deleteMany({ where: { customerId: { in: customers } } });
  await prisma.payment.deleteMany({ where: { customerId: { in: customers } } });
  await prisma.invoice.deleteMany({ where: { id: { in: billIds } } });
  await prisma.billImport.deleteMany({ where: { fileName: `${tag}.xlsx` } });
  await prisma.customerProductPrice.deleteMany({ where: { customerId: { in: customers } } });
  await prisma.customer.deleteMany({ where: { id: { in: customers } } });
  await prisma.product.deleteMany({ where: { id: { in: products } } });
  await prisma.color.deleteMany({ where: { name: { startsWith: tag } } });
  await prisma.moneyAccount.deleteMany({ where: { id: { in: accounts } } });
  await prisma.auditLog.deleteMany({ where: { userId: user.id } });
  await prisma.user.delete({ where: { id: user.id } });
  check("nothing of this run is left in Cash & Bank", await prisma.moneyMovement.count({ where: { id: { notIn: moneyBefore } } }), 0);
  await prisma.$disconnect();
}
console.log(failures ? `${failures} check(s) FAILED.` : "All checks passed.");
process.exit(failures ? 1 : 0);
