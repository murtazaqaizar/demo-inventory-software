/**
 * The second round of billing mistakes (January 2027) can't happen again: an
 * oversold bill that couldn't be corrected, a cheque entered twice or lost in a
 * re-issue, payments left on a bill that owes nothing, an import undone while one
 * of its bills is voided, and wrong questions on old bills.
 *
 *   npm run verify:billing2-fixes
 *
 * Runs the real save actions. Writes its own records and removes them at the end.
 * LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

process.env.TZ = "Asia/Karachi"; // the shop's time, as the server sets it
const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:billing2-fixes only runs against a local database. Set TEST_DATABASE_URL to one.");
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
const { runBillImport, undoBillImportAction } = await import("../src/app/(app)/billing/import/actions.js");
const { createReturn } = await import("../src/app/(app)/returns/actions.js");
const { recordMovement } = await import("../src/app/(app)/products/actions.js");
const { recordCustomerPayment, addBillToPayment } = await import("../src/app/(app)/customers/actions.js");
const { setChequeStatus } = await import("../src/app/(app)/cheques/actions.js");
const { getCustomerBalance, getLaterPaidByInvoice, getAging } = await import("../src/lib/receivables.js");
const { safeAction } = await import("../src/lib/action-errors.js");
const { tallyOrder, billedByGroup } = await import("../src/lib/website/tally.js");
const { default: ReissuePage } = await import("../src/app/(app)/billing/[id]/reissue/page.js");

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

const tag = `zz-bfix2-${Date.now()}`;
const user = await prisma.user.create({ data: { name: tag, username: tag, passwordHash: "x", role: "OWNER" } });
signedIn.user = { id: user.id, name: user.name, username: user.username, role: "OWNER" };
const moneyBefore = (await prisma.moneyMovement.findMany({ select: { id: true } })).map((m) => m.id);
const cash = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "CASH" }, orderBy: { createdAt: "asc" } });
const bank = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "BANK" }, orderBy: { createdAt: "asc" } });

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
const owes = async (customerId: string) => (await getCustomerBalance(customerId)) / 100;
const aged = async (customerId: string) => ((await getAging()).find((a) => a.customerId === customerId)?.total ?? 0) / 100;
const paidLater = async (customerId: string, ...ids: string[]) => {
  const m = await getLaterPaidByInvoice([customerId]);
  return ids.map((id) => (m.get(id) ?? 0) / 100);
};
const inAccount = async (accountId: string) => ((await prisma.moneyMovement.aggregate({ where: { accountId }, _sum: { amountPaisa: true } }))._sum.amountPaisa ?? 0) / 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const cheque = (number: string, amountRs: number) => ({ method: "CHEQUE", amountRs, chequeNumber: `${tag}-${number}`, chequeBank: "HBL" });
// Runs `steps` while another connection holds rows, then lets go of them.
const holding = (take: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown>, steps: () => Promise<void>) =>
  prisma.$transaction(async (tx) => {
    await take(tx);
    await steps();
  }, { timeout: 20_000 });
// What the re-issue page hands to its form.
async function reissueForm(id: string) {
  const find = (node: unknown): Record<string, unknown> | null => {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) return node.map(find).find(Boolean) ?? null;
    const props = (node as { props?: Record<string, unknown> }).props;
    if (!props) return null;
    return props.reissue ? props : find(props.children);
  };
  const props = find(await ReissuePage({ params: Promise.resolve({ id }) } as never))!;
  const initial = Object.values(props).find((v) => v && typeof v === "object" && "payments" in v) as { payments: Record<string, unknown>[] };
  // The form sends nothing for an account that is not set.
  return { payments: initial.payments.map((p) => ({ ...p, accountId: p.accountId ?? undefined })), cheques: (props.reissue as { cheques?: unknown[] }).cheques };
}

try {
  await part("A bill sold past stock can be corrected (B1)", async () => {
    const c = (await newCustomer()).id;
    const p = (await prisma.product.create({ data: { code: `${tag}-over`, name: `${tag} over`, latestCostPaisa: 500_00 } })).id;
    const over = { confirmShortStock: true, shortStockReason: "late purchase" };
    const a = await bill(c, p, 10, over);
    await bill(c, p, 10, over);
    check("a note can be added", (await edit(a, form(c, p, 10, { notes: "x" }))).ok, true);
    check("it can be lowered", (await edit(a, form(c, p, 4))).ok, true);
    check("it can be re-issued as it is", (await reissue(a, form(c, p, 4))).ok, true);
    const b = await prisma.invoice.findFirstOrThrow({ where: { customerId: c, status: "ACTIVE" }, orderBy: { number: "desc" } });
    check("selling more of it still asks", Boolean((await edit(b.id, form(c, p, 5))).shortStock), true);
  });

  await part("An import undone while one of its bills is being voided (B2)", async () => {
    const start = await inAccount(cash.id);
    const headers = ["old_bill_no", "date", "customer", "item", "qty", "rate_rs", "paid_rs", "paid_by"];
    const rows = [{ line: 2, cells: [`${tag}-77`, "15/03/2026", `${tag} imported`, "rod", "5", "100", "500", "cash"] }];
    const done = must(await runBillImport({ headers, rows }, `${tag}.xlsx`, true)) as unknown as { result: { importId: string } };
    const inv = await prisma.invoice.findFirstOrThrow({ where: { oldBillNo: `${tag}-77` } });
    let voided: Promise<unknown> = Promise.resolve();
    let undone: Promise<unknown> = Promise.resolve();
    await holding(
      (tx) => tx.$queryRaw`SELECT 1 FROM "Invoice" WHERE "id" = ${inv.id} FOR UPDATE`,
      async () => {
        voided = voidInvoice(fd({ invoiceId: inv.id, reason: "x" }));
        await sleep(700);
        undone = undoBillImportAction(done.result.importId);
        await sleep(900);
      }
    );
    await Promise.all([voided, undone]);
    check("its cash goes out once", (await inAccount(cash.id)) - start, 0);
  });

  await part("A re-issue keeps the cheque (B3)", async () => {
    const { c, p } = await fresh();
    const start = await inAccount(bank.id);
    const a = await bill(c, p, 5, { payments: [cheque("1", 3000), cheque("2", 1000)] });
    const first = await prisma.cheque.findFirstOrThrow({ where: { number: `${tag}-1` } });
    const second = await prisma.cheque.findFirstOrThrow({ where: { number: `${tag}-2` } });
    must(await setChequeStatus(fd({ chequeId: first.id, status: "CLEARED", accountId: bank.id })));
    must(await setChequeStatus(fd({ chequeId: second.id, status: "BOUNCED" })));
    await age(a);
    const seed = await reissueForm(a);
    check("the form has the cheque, not the bounced one", seed.payments.map((x) => [x.method, x.amountRs, x.chequeNumber, x.chequeBank]), [["CHEQUE", 3000, `${tag}-1`, "HBL"]]);
    check("and is told it had cleared", seed.cheques, [{ number: `${tag}-1`, cleared: true }]);
    const r = await reissue(a, form(c, p, 5, { payments: seed.payments }));
    check("it saves: not refused as the same cheque", r.ok, true);
    check("the customer owes the rest", await owes(c), 2000);
    const now = await prisma.cheque.findMany({ where: { number: `${tag}-1` }, orderBy: { createdAt: "asc" }, select: { status: true } });
    check("the cheque is pending again, its money out of the bank", [now.map((x) => x.status), (await inAccount(bank.id)) - start], [["CLEARED", "PENDING"], 0]);
  });

  await part("A cancelled website order whose bill came back in full (B4)", async () => {
    const order = {
      ref: "ABS-2026-0001", status: "CANCELLED", payment: "COD", customerPhone: "", shippingPaisa: 0, totalPaisa: 170000, discountPaisa: 10000,
      refundedPaisa: 0, placedAt: new Date(), items: [], slips: [], closedReason: null, acceptedMark: null,
    };
    const conflicts = (returnedPaisa: number, ratePaisa = 60000, discountPaisa = 10000) =>
      tallyOrder(order as never, [{
        number: 1, status: "ACTIVE", customerPhone: null, isCashCustomer: false, discountPaisa, paidBy: [], returnedPaisa,
        items: [{ productId: "x", description: null, qtyMilli: 3000, ratePaisa, isSample: false }],
      }] as never, new Map()).conflicts.length;
    check("two paisa of rounding is not a difference", conflicts(169998), 0);
    check("a rupee is", conflicts(169900) > 0, true);
    check("so is a bill under a rupee that never came back", conflicts(0, 20, 0) > 0, true);
  });

  await part("A custom item returned without a bill (B5)", async () => {
    const { c, p } = await fresh();
    const pump = { description: "Pump", qty: 2, rateRs: 1000, costRs: 1 };
    const a = must(await createInvoice({ customerId: c, items: [line(p, 1), pump] })).invoiceId!;
    must(await createReturn({ customerId: c, items: [{ description: " pump", qty: 2, rateRs: 1000 }] }));
    check("can't be taken off its bill as well", (await edit(a, { customerId: c, items: [line(p, 1)] })).ok, false);
    check("so the customer owes what they kept", await owes(c), 1000);
    check("another change is fine", (await edit(a, { customerId: c, items: [line(p, 2), pump] })).ok, true);
  });

  await part("The same cheque twice (B6)", async () => {
    const { c, p } = await fresh({ openingBalancePaisa: 5000_00 });
    must(await recordCustomerPayment(fd({ customerId: c, amountRs: "2000", method: "CHEQUE", chequeNumber: `${tag}-9`, chequeBank: "HBL" })));
    check("one recorded as a payment can't go on a bill", (await createInvoice(form(c, p, 2, { payments: [cheque("9", 2000)] }))).ok, false);
    const a = await bill(c, p, 2, { payments: [cheque("10", 2000)] });
    check("nor one from another bill", (await createInvoice(form(c, p, 2, { payments: [cheque("10", 2000)] }))).ok, false);
    const b = await bill(c, p, 2);
    check("nor by an edit", (await edit(b, form(c, p, 2, { payments: [cheque("10", 2000)] }))).ok, false);
    check("a bill's own cheque stays through an edit", (await edit(a, form(c, p, 2, { notes: "x", payments: [cheque("10", 2000)] }))).ok, true);
    check("and a re-issue", (await reissue(a, form(c, p, 2, { payments: [cheque("10", 2000)] }))).ok, true);
    const blank = { method: "CHEQUE", amountRs: 1000 };
    await bill(c, p, 1, { payments: [blank] });
    const d = await bill(c, p, 1, { payments: [blank] });
    check("two without a number are not the same cheque", (await edit(d, form(c, p, 1, { notes: "x", payments: (await reissueForm(d)).payments }))).ok, true);
    check("two people saving it at once: one is refused", (await Promise.all([1, 2].map(() => createInvoice(form(c, p, 1, { payments: [cheque("11", 1000)] }))))).filter((r) => r.ok).length, 1);
  });

  await part("A re-issue for the same day keeps each day's cash (B7)", async () => {
    const { c, p } = await fresh();
    const day = ymd(new Date(Date.now() - 3 * 86_400_000));
    const paid = { date: day, payments: [{ method: "CASH", amountRs: 5000, accountId: cash.id }] };
    const a = await bill(c, p, 5, paid);
    await prisma.invoice.update({ where: { id: a }, data: { createdAt: new Date(Date.now() - 3 * 86_400_000) } });
    const before = (await prisma.moneyMovement.findMany({ select: { id: true } })).map((m) => m.id);
    must(await reissue(a, form(c, p, 5, { ...paid, notes: "x" })));
    const added = await prisma.moneyMovement.findMany({ where: { id: { notIn: before } } });
    check("both rows are on the bill's day", added.map((m) => [ymd(m.date), m.amountPaisa / 100]).sort((x, y) => Number(x[1]) - Number(y[1])), [[day, -5000], [day, 5000]]);
  });

  await part("Questions on old bills (B8, B14)", async () => {
    const c = (await newCustomer()).id;
    const counted = await prisma.moneyAccount.create({ data: { name: `${tag} drawer`, kind: "CASH" } });
    await prisma.moneyMovement.create({ data: { accountId: counted.id, type: "ADJUST", amountPaisa: 100_00, note: `${tag} opening` } as never });
    const old = (no: string, amountRs: number, extra: object = {}) => ({
      customerId: c, items: [{ description: "rod", qty: 1, rateRs: 500 }], isOld: true, oldBillNo: `${tag}-${no}`, date: "2015-06-01",
      payments: [{ method: "CASH", amountRs, accountId: counted.id }], ...extra,
    });
    check("money that may be counted already is asked about", Boolean(((await createInvoice(old("A1", 300))) as Result).oldMoney), true);
    const a = must(await createInvoice(old("A1", 300, { confirmOldMoney: true }))).invoiceId!;
    check("not when only a note changes", (await edit(a, old("A1", 300, { notes: "x" }))).ok, true);
    check("but again when the money does", Boolean((await edit(a, old("A1", 400))).oldMoney), true);
    const again = (await reissue(a, old("A1", 300, { notes: "y" }))) as Result;
    check("nor by a re-issue with the same money", again.ok, true);

    const free = (no: string, extra: object = {}) => old(no, 0, { payments: [], ...extra });
    const twin = (await createInvoice(free("a1 "))) as Result;
    check("the same old bill number is asked about", [twin.ok, typeof twin.sameOldBill], [false, "string"]);
    check("and saved after a yes", (await createInvoice(free("a1", { confirmSameOldBill: true }))).ok, true);
    const b = must(await createInvoice(free("B1"))).invoiceId!;
    check("an edit that keeps its number isn't", (await edit(b, free("B1", { notes: "x" }))).ok, true);
    check("one that takes another's is", typeof (await edit(b, free("A1"))).sameOldBill, "string");
  });

  await part("A color taken off a product, then a void (B9)", async () => {
    const c = (await newCustomer()).id;
    const p = (await prisma.product.create({ data: { code: `${tag}-color`, name: `${tag} color`, latestCostPaisa: 500_00 } })).id;
    const colorId = (await prisma.color.create({ data: { name: `${tag} blue`, hex: "#0000ff" } })).id;
    await prisma.productColor.create({ data: { productId: p, colorId } });
    must(await recordMovement(fd({ productId: p, kind: "ADJUST", qty: "2", colorId })));
    const blue = (extra: object = {}) => ({ customerId: c, items: [line(p, 1, 1000, { colorId })], ...extra });
    const a = must(await createInvoice(blue())).invoiceId!;
    const b = must(await createInvoice(blue())).invoiceId!;
    await prisma.productColor.deleteMany({ where: { productId: p } });
    must(await recordMovement(fd({ productId: p, kind: "ADJUST", qty: "50" })));
    must(await voidInvoice(fd({ invoiceId: a, reason: "x" })));
    check("the rest can still be sold", (await createInvoice(form(c, p, 1))).ok, true);
    check("an edit works too", (await edit(b, form(c, p, 1))).ok, true);
    const left = await prisma.stockMovement.groupBy({ by: ["colorId"], where: { productId: p }, _sum: { qtyMilli: true } });
    check("all goods are in no color", left.filter((r) => r._sum.qtyMilli).map((r) => [r.colorId, r._sum.qtyMilli]), [[null, 50_000]]);
  });

  await part("A deleted product on a bill that is edited", async () => {
    const shown = async (id: string) => (await prisma.product.findUniqueOrThrow({ where: { id } })).active;
    const { c, p } = await fresh();
    const id = await bill(c, p, 5);
    await prisma.product.update({ where: { id: p }, data: { active: false } });
    must(await edit(id, form(c, p, 5, { notes: "x" })));
    check("stays deleted when none of it comes back", await shown(p), false);
    must(await edit(id, form(c, p, 3)));
    check("shows again when the bill is lowered", await shown(p), true);
    await prisma.product.update({ where: { id: p }, data: { active: false } });
    must(await edit(id, { customerId: c, items: [{ description: `${tag} other`, qty: 1, rateRs: 100, costRs: 1 }] }));
    check("and when it is taken off", await shown(p), true);
  });

  await part("Payments linked to a bill that changes (B10, B11, B12)", async () => {
    const { c, p } = await fresh();
    const other = (await newCustomer()).id;
    const older = await bill(c, p, 1);
    const a = await bill(c, p, 5);
    const wrong = must(await recordCustomerPayment(fd({ customerId: other, amountRs: "5000", method: "CASH", confirmOverpay: "1" }))) as unknown as { id: string };
    await prisma.paymentAllocation.create({ data: { paymentId: wrong.id, invoiceId: a, amountPaisa: 5000_00 } });
    await pay(c, a, 5000);
    const now = must(await reissue(a, form(c, p, 5))).invoiceId!;
    check("another customer's payment doesn't push out the real one", await paidLater(c, older, now), [0, 5000]);

    for (const how of ["edit", "re-issue"]) {
      const { c: v, p: q } = await fresh();
      const x = await bill(v, q, 5);
      const py = must(await recordCustomerPayment(fd({ customerId: v, amountRs: "5000", method: "CASH", [`bill_${x}`]: "5000" }))) as unknown as { id: string };
      must(await edit(x, form(v, q, 5, { isOld: true, recordOnly: true })));
      const y = await bill(v, q, 5);
      must(await addBillToPayment({ paymentId: py.id, invoiceId: y, amountRs: 5000 }));
      must(how === "edit" ? await edit(x, form(v, q, 5)) : await reissue(x, form(v, q, 5)));
      check(`record only and back by ${how}: who owes me agrees with the balance`, [await owes(v), await aged(v)], [5000, 5000]);
    }

    const { c: w, p: r } = await fresh();
    const big = await bill(w, r, 5);
    const paid = must(await recordCustomerPayment(fd({ customerId: w, amountRs: "5000", method: "CASH", [`bill_${big}`]: "5000" }))) as unknown as { id: string };
    must(await edit(big, form(w, r, 3)));
    const next = await bill(w, r, 2);
    check("a bill made smaller frees the rest of its payment", (await addBillToPayment({ paymentId: paid.id, invoiceId: next, amountRs: 2000 })).ok, true);
    check("so both are paid", [await owes(w), ...(await paidLater(w, big, next))], [0, 3000, 2000]);
  });

  await part("Two saves crossing (M5 and the message)", async () => {
    const { c, p } = await fresh();
    const second = (await newCustomer()).id;
    const a = await bill(c, p, 1);
    let saved: Promise<Result> = Promise.resolve({ ok: false });
    let early: unknown = "waiting";
    await holding(
      (tx) => tx.$queryRaw`SELECT 1 FROM "Customer" WHERE "id" = ${c} FOR NO KEY UPDATE`,
      async () => {
        await holding(
          async (tx) => {
            await tx.$queryRaw`SELECT 1 FROM "Invoice" WHERE "id" = ${a} FOR UPDATE`;
            await tx.invoice.update({ where: { id: a }, data: { customerId: second } });
          },
          async () => {
            saved = reissue(a, form(second, p, 1));
            await sleep(1000);
          }
        );
        early = await Promise.race([saved.then((r) => r.ok), sleep(2500).then(() => "waiting")]);
      }
    );
    await saved;
    check("a re-issue holds the customer the bill has now", early, true);

    const cross = (one: string, two: string) =>
      safeAction(() =>
        prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "Customer" WHERE "id" = ${one} FOR UPDATE`;
          await sleep(400);
          await tx.$queryRaw`SELECT 1 FROM "Customer" WHERE "id" = ${two} FOR UPDATE`;
          return { ok: true as const };
        }, { timeout: 20_000 }),
        (error) => ({ ok: false as const, error })
      );
    const both = (await Promise.all([cross(c, second), cross(second, c)])) as Result[];
    check("the one that is stopped says to press Save again", both.filter((r) => !r.ok).map((r) => /press save again/i.test(r.error ?? "")), [true]);
  });

  await part("Outside items with Urdu names on a website order", async () => {
    const item = (code: string) => ({ code, brand: "", model: code, name: "x", qty: 2, unitPricePaisa: 100 });
    const entry = (productId: string, label: string) => ({ productId, stockMilli: 0, labels: [label] });
    const g = billedByGroup(
      [item("W1"), item("W2")] as never,
      [{
        number: 1, status: "ACTIVE", customerPhone: null, isCashCustomer: false, discountPaisa: 0, paidBy: [], returnedPaisa: 0,
        items: [{ productId: null, description: "پمپ (from outside)", qtyMilli: 2000, ratePaisa: 100, isSample: false }],
      }] as never,
      new Map([["W1", entry("a", "ہتھوڑا")], ["W2", entry("b", "پمپ")]]) as never
    );
    check("count for the right item", g.groups.map((x) => [x.codes[0], x.billedMilli]), [["W1", 0], ["W2", 2000]]);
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
