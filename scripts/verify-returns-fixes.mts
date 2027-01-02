/**
 * Returns against a bill, to the paisa, and the other return and product bugs of the
 * second January 2027 hunt (T1 to T9).
 *
 *   npm run verify:returns-fixes
 *
 * Runs the real save actions. Writes its own records and removes them at the end.
 * LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:returns-fixes only runs against a local database. Set TEST_DATABASE_URL to one.");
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
const { createReturn, getReturnBills } = await import("../src/app/(app)/returns/actions.js");
const { createProduct, deleteProduct, recordMovement, updateProduct } = await import("../src/app/(app)/products/actions.js");
const { createPurchase } = await import("../src/app/(app)/purchases/actions.js");
const { getCustomerBalance } = await import("../src/lib/receivables.js");
const { getIncomeStatement } = await import("../src/lib/reports.js");

const { runImport } = await import("../src/app/(app)/products/import/actions.js");
const { getSalesReport } = await import("../src/lib/sales-report.js");
const { getBalanceSheet } = await import("../src/lib/balance-sheet.js");
const { buildStatement } = await import("../src/lib/statement.js");
const { createMcpServer } = await import("../src/lib/mcp/server.js");
const { runWithMcpActor } = await import("../src/lib/mcp/context.js");
const { undoMcpAction } = await import("../src/lib/mcp/undo.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
type Credit = typeof import("../src/lib/return-credit.js");
// Not there in the old code: the checks that need it then fail on their own.
const credit: Credit | null = await import("../src/lib/return-credit.js" as string).catch(() => null);

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
async function section(title: string, run: () => Promise<void>) {
  console.log(title);
  try {
    await run();
  } catch (e) {
    failures++;
    console.log(`  FAIL  stopped: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
  }
}

type Result = { ok: boolean; error?: string };
const T = `zzret${Date.now().toString(36)}`;
const started = new Date();
const user = await prisma.user.create({ data: { name: T, username: T, passwordHash: "x", role: "OWNER" } });
signedIn.user = { id: user.id, name: T, username: T, role: "OWNER" };
const category = await prisma.category.create({ data: { name: `${T} cat`, unitId: "unit_piece" } });
const red = await prisma.color.create({ data: { name: `${T} Red`, hex: "#ff0000" } });
const blue = await prisma.color.create({ data: { name: `${T} Blue`, hex: "#0000ff" } });
const shop = await prisma.location.findUniqueOrThrow({ where: { id: "loc_shop" } });
const store = await prisma.location.create({ data: { name: `${T} store` } });

const fd = (o: Record<string, string | string[]>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) for (const x of [v].flat()) f.append(k, x);
  return f;
};
let n = 0;
const newCustomer = () => prisma.customer.create({ data: { name: `${T} c${++n}` } });
const move = (productId: string, kind: string, qty: number, extra: Record<string, string> = {}): Promise<Result> =>
  recordMovement(fd({ productId, kind, qty: String(qty), ...extra }));
const must = <R extends Result>(r: R): R => {
  if (!r.ok) throw new Error(`set-up save refused: ${JSON.stringify(r)}`);
  return r;
};
/** A product at Rs `cost`, with `qty` added as stock (of each color). */
async function newProduct(qty: number, cost: number, colorIds: string[] = []) {
  const p = await prisma.product.create({
    data: {
      code: `${T}-${++n}`, name: category.name, size: `${T} s${n}`, categoryId: category.id, latestCostPaisa: cost * 100,
      colors: { create: colorIds.map((colorId) => ({ colorId })) },
    },
  });
  for (const c of colorIds.length ? colorIds : [""]) if (qty) must(await move(p.id, "ADD_STOCK", qty, c ? { colorId: c } : {}));
  return p;
}
type Product = Awaited<ReturnType<typeof newProduct>>;
const edit = (p: Product, extra: Record<string, string | string[]> = {}): Promise<Result> =>
  updateProduct(fd({ productId: p.id, categoryId: category.id, size: p.size!, minStock: "0", ...extra }));
const stock = async (productId: string, where: object = {}) =>
  ((await prisma.stockMovement.aggregate({ where: { productId, ...where }, _sum: { qtyMilli: true } }))._sum.qtyMilli ?? 0) / 1000;
const owes = async (id: string) => (await getCustomerBalance(id)) / 100;
type Item = { productId?: string; description?: string; colorId?: string; qty: number; rateRs: number; costRs?: number; isSample?: boolean };
async function bill(customerId: string, items: Item[], extra: object = {}): Promise<string> {
  const r = await createInvoice({ customerId, items, payments: [], confirmBelowCost: true, ...extra });
  if (!r.ok) throw new Error(`bill refused: ${JSON.stringify(r)}`);
  return (r as { invoiceId: string }).invoiceId;
}
const giveBack = (customerId: string, items: Item[], extra: object = {}): Promise<Result & { moreThanSold?: string }> =>
  createReturn({ customerId, refundMethod: "CREDIT_TO_ACCOUNT", items, ...extra });
const voidBill = (invoiceId: string): Promise<Result> => voidInvoice(fd({ invoiceId, reason: "test reason" }));
const profit = async () => {
  const s = (await getIncomeStatement(new Date(Date.now() - 864e5), new Date(Date.now() + 864e5))).statement;
  return { net: s.netPaisa / 100, loss: s.stockLossPaisa / 100 };
};
const buy = (productId: string, qty: number, costRs: number, extra: object = {}) =>
  ({ paidBy: "CASH", items: [{ productId, qty, unitCostRs: costRs }], ...extra });
// The AI tools, as the same owner.
const actor = { id: user.id, name: T, username: T, role: "OWNER" as const, access: { role: "OWNER" as const, permissions: [] }, scope: "mcp:read mcp:write", tokenId: T };
const client = new Client({ name: "verify", version: "1" });
const [serverEnd, clientEnd] = InMemoryTransport.createLinkedPair();
await createMcpServer(actor, "http://localhost:3000").connect(serverEnd);
await client.connect(clientEnd);
type Reply = { error?: string; summary?: { total: { paisa: number }; items: { lineTotal: { paisa: number } }[] } };
const ai = (args: object): Promise<Reply> =>
  runWithMcpActor(actor, async () => {
    const r = await client.callTool({ name: "create_return", arguments: args as Record<string, unknown> });
    const text = (r.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");
    return r.isError ? { error: text } : (JSON.parse(text) as Reply);
  });

const meters = await prisma.category.create({ data: { name: `${T} m`, unit: { create: { name: `${T} metre`, short: T.slice(-8), decimals: true } } } });
const cable = async () => {
  const p = await prisma.product.create({ data: { code: `${T}-${++n}`, name: meters.name, size: `${T} s${n}`, categoryId: meters.id, latestCostPaisa: 100 } });
  must(await move(p.id, "ADD_STOCK", 1_000_000));
  return p;
};
const rateOf = async (customerId: string, invoiceId: string, key: string) => (await getReturnBills(customerId)).find((b) => b.id === invoiceId)!.rates[key];
const refunded = async (customerId: string) => {
  const notes = await prisma.creditNote.findMany({ where: { customerId }, select: { number: true } });
  const rows = await prisma.moneyMovement.findMany({ where: { type: "REFUND", note: { in: notes.map((x) => `Refund on credit note #${x.number}`) } } });
  return -rows.reduce((s, r) => s + r.amountPaisa, 0) / 100;
};
const isActive = async (id: string) => (await prisma.product.findUniqueOrThrow({ where: { id } })).active;
const startUnexplained = (await getBalanceSheet()).unexplainedPaisa;
const rand = (a: number, b: number) => a + Math.floor(Math.random() * (b - a + 1));

try {
  await section("T1. A full return gives back exactly what the bill charged", async () => {
    for (const [qty, rateRs, discountRs] of [[3, 350, 50], [7, 1200, 100], [1600, 5, 500], [12000, 7, 2500], [16000, 5, 1000]]) {
      const c = await newCustomer();
      const p = await cable();
      const id = await bill(c.id, [{ productId: p.id, qty, rateRs }], { discountRs });
      const r = await giveBack(c.id, [{ productId: p.id, qty, rateRs: await rateOf(c.id, id, p.id) }], { invoiceId: id });
      check(`${qty} x ${rateRs} less ${discountRs}: nothing left owing`, [r.ok, await owes(c.id)], [true, 0]);
      const s = (await getSalesReport({ from: new Date(2000, 0), to: new Date(2100, 0), view: "bill", customerId: c.id })).totals;
      check("  the sales report is at nothing, the stock is back", [s.netPaisa, await stock(p.id)], [0, 1_000_000]);
    }
    const c = await newCustomer();
    const p = await cable();
    const id = await bill(c.id, [{ productId: p.id, qty: 16000, rateRs: 5 }], { discountRs: 1000, payments: [{ method: "CASH", amountRs: 79000 }] });
    must(await giveBack(c.id, [{ productId: p.id, qty: 16000, rateRs: await rateOf(c.id, id, p.id) }], { invoiceId: id, refundMethod: "CASH_REFUND" }));
    check("a cash refund is what was paid", [await refunded(c.id), await owes(c.id)], [79000, 0]);

    const d = await newCustomer();
    const half = await bill(d.id, [{ productId: p.id, qty: 2.5, rateRs: 33.33 }]);
    const parts = [];
    for (let i = 0; i < 5; i++) parts.push((await giveBack(d.id, [{ productId: p.id, qty: 0.5, rateRs: 33.33 }], { invoiceId: half })).ok);
    check("half a metre at a time is never refused, and ends at nothing owed", [parts, await owes(d.id)], [[true, true, true, true, true], 0]);

    const e = await newCustomer();
    const mixed = await bill(e.id, [{ productId: p.id, qty: 7, rateRs: 11 }, { description: "Fitting job", qty: 3, rateRs: 333, costRs: 1 }], { discountRs: 50 });
    const key = "custom:fitting job";
    check("the rate of a custom item is filled in too", typeof (await rateOf(e.id, mixed, key)), "number");
    must(await giveBack(e.id, [{ description: "fitting JOB", qty: 3, rateRs: (await rateOf(e.id, mixed, key)) ?? 300 }, { productId: p.id, qty: 7, rateRs: await rateOf(e.id, mixed, p.id) }], { invoiceId: mixed }));
    check("with it the whole bill comes to nothing", await owes(e.id), 0);
    check("the statement says the same", (await buildStatement(e.id) as { closing?: number } | null)?.closing ?? (await owes(e.id)), 0);

    const f = await newCustomer();
    const cut = await bill(f.id, [{ productId: p.id, qty: 10, rateRs: 100 }]);
    must(await giveBack(f.id, [{ productId: p.id, qty: 4, rateRs: 50 }], { invoiceId: cut }));
    must(await giveBack(f.id, [{ productId: p.id, qty: 6, rateRs: 100 }], { invoiceId: cut }));
    check("a lower rate given for damaged goods is kept", await owes(f.id), 200);
    check("more than the bill charged is still refused", (await giveBack(c.id, [{ productId: p.id, qty: 1, rateRs: 5 }], { invoiceId: id })).ok, false);
  });

  await section("T1. The AI tool shows and saves the same total, and undo takes it all back", async () => {
    const c = await newCustomer();
    const p = await cable();
    const id = await bill(c.id, [{ productId: p.id, qty: 3, rateRs: 350 }], { discountRs: 50 });
    const args = { customerId: c.id, invoiceId: id, items: [{ productId: p.id, qty: 3, rateRs: 333.33 }] };
    const shown = (await ai({ ...args, mode: "preview" })).summary;
    check("the preview and its lines come to 1,000", [shown?.total.paisa, shown?.items.reduce((s, l) => s + l.lineTotal.paisa, 0)], [100000, 100000]);
    const saved = await ai({ ...args, mode: "commit", idempotencyKey: `${T}-return-1` });
    check("so does the save", [saved.error, await owes(c.id)], [undefined, 0]);
    const row = await prisma.mcpIdempotency.findFirstOrThrow({ where: { userId: user.id, toolName: "create_return" } });
    const undone = await runWithMcpActor(actor, () => undoMcpAction(row.id, { id: user.id, username: T }));
    check("undo puts back the charge and the stock", [undone.ok, await owes(c.id), await stock(p.id)], [true, 1000, 999_997]);
  });

  await section("T1. 4,000 random discounted bills through the calculation", async () => {
    if (!credit) return check("the calculation is there", false, true);
    const { billCredit, settleReturn, lineKey } = credit;
    const total = (ls: { qtyMilli: number; ratePaisa: number }[]) => ls.reduce((s, l) => s + Number((BigInt(l.qtyMilli) * BigInt(l.ratePaisa) * BigInt(2) + BigInt(1000)) / BigInt(2000)), 0);
    let refused = 0, notExact = 0, over = 0, linesOff = 0, wildOver = 0;
    for (let t = 0; t < 4000; t++) {
      const whole = Math.random() < 0.5;
      const items = Array.from({ length: rand(1, 6) }, (_, i) => ({
        id: `i${rand(1, 1e6)}-${i}`, productId: Math.random() < 0.8 ? `p${rand(1, 4)}` : null, description: `job ${rand(1, 2)}`,
        isSample: Math.random() < 0.1, qtyMilli: whole ? rand(1, Math.random() < 0.1 ? 20000 : 60) * 1000 : rand(1, 50000),
        ratePaisa: Math.random() < 0.7 ? rand(1, 3000) * 100 : rand(1, 300000),
      }));
      const before = total(items.filter((i) => !i.isSample));
      const number = t, discountPaisa = Math.floor(before * Math.random() * 0.3);
      type Back = { productId: string | null; description: string | null; name: string; qtyMilli: number; ratePaisa: number };
      // Everything comes back at the rates the form shows, in random pieces.
      const todo = Object.entries(billCredit({ number, discountPaisa, items }, []).goods).flatMap(([key, g]) => [
        ...g.sold.map((s) => ({ key, left: s.qtyMilli, ratePaisa: Math.floor((s.chargedPaisa * 1000) / s.qtyMilli) })),
        ...(g.samplesMilli ? [{ key, left: g.samplesMilli, ratePaisa: 0 }] : []),
      ]);
      const back: Back[] = [];
      const charged = before - discountPaisa;
      // Two rates a paisa apart are told apart only by quantity: not a fair full return.
      const near = todo.some((a) => todo.some((b) => a !== b && a.key === b.key && Math.abs(a.ratePaisa - b.ratePaisa) <= 1 + 1000 / Math.min(1000, a.left, b.left)));
      let bad = false;
      while (todo.length && !bad) {
        const i = rand(0, todo.length - 1), g = todo[i];
        const some = Math.random() < 0.4 ? g.left : whole ? rand(1, Math.max(1, g.left / 1000)) * 1000 : rand(1, g.left);
        const from = items.find((x) => lineKey(x) === g.key)!;
        const r = settleReturn(billCredit({ number, discountPaisa, items }, back), [{ productId: from.productId, description: from.description, name: g.key, qtyMilli: some, ratePaisa: g.ratePaisa }]);
        if ("error" in r) bad = true;
        else {
          if (total(r.lines) !== r.totalPaisa || r.lines.reduce((s, l) => s + l.qtyMilli, 0) !== some || (whole && r.lines.some((l) => l.qtyMilli % 1000))) linesOff++;
          back.push(...r.lines);
          if (total(back) > charged) over++;
          g.left -= some;
          if (g.left === 0) todo.splice(i, 1);
        }
      }
      if (bad) { if (!near) refused++; }
      else if (!near && total(back) !== charged) notExact++;
      // Any rates at all: never more than the bill charged.
      const wild: Back[] = [];
      for (let k = 0; k < 6; k++) {
        const from = items[rand(0, items.length - 1)];
        const r = settleReturn(billCredit({ number, discountPaisa, items }, wild), [{ productId: from.productId, description: from.description, name: "x", qtyMilli: rand(1, from.qtyMilli), ratePaisa: Math.round(from.ratePaisa * Math.random() * 1.3) }]);
        if (!("error" in r)) wild.push(...r.lines);
        if (total(wild) > charged) wildOver++;
      }
    }
    check("no part is refused, and all of it is exactly the charge", { refused, notExact }, { refused: 0, notExact: 0 });
    check("never more than the charge, and the saved lines add up", { over, wildOver, linesOff }, { over: 0, wildOver: 0, linesOff: 0 });
  });

  await section("T1. 40 random discounted bills through the real save", async () => {
    const goods = [await cable(), await cable(), await cable()];
    const wrong: string[] = [];
    for (let t = 0; t < 40; t++) {
      const c = await newCustomer();
      const items = goods.slice(0, rand(1, 3)).map((p) => ({ productId: p.id, qty: t % 2 ? rand(1, 300) : rand(1, 300000) / 1000, rateRs: rand(1, 2000) }));
      const sum = items.reduce((s, i) => s + Math.round((Math.round(i.qty * 1000) * i.rateRs * 100) / 1000), 0) / 100;
      const cash = t % 4 === 0;
      const discountRs = Math.floor(sum * Math.random() * 0.2);
      const net = Math.round((sum - discountRs) * 100) / 100;
      const id = await bill(c.id, items, { discountRs, payments: cash ? [{ method: "CASH", amountRs: net }] : [] });
      const rates = (await getReturnBills(c.id))[0].rates;
      const extra = { invoiceId: id, refundMethod: cash ? "CASH_REFUND" : "CREDIT_TO_ACCOUNT" };
      const first = items.map((i) => ({ productId: i.productId, qty: Math.round(i.qty * 400) / 1000, rateRs: rates[i.productId] })).filter((i) => i.qty > 0);
      const rest = items.map((i, k) => ({ productId: i.productId, qty: Math.round((i.qty - (first.find((f) => f.productId === i.productId)?.qty ?? 0)) * 1000) / 1000, rateRs: rates[i.productId], k }));
      const a = t % 3 ? await giveBack(c.id, first, extra) : { ok: true };
      const b = await giveBack(c.id, t % 3 ? rest.map(({ productId, qty, rateRs }) => ({ productId, qty, rateRs })) : items.map((i) => ({ ...i, rateRs: rates[i.productId] })), extra);
      if (!a.ok || !b.ok || (await owes(c.id)) !== 0 || (cash && (await refunded(c.id)) !== net)) wrong.push(`${JSON.stringify(items)} less ${discountRs}: owes ${await owes(c.id)} ${(b as Result).error ?? ""}`);
    }
    check("every one comes to nothing owed, cash refunds to what was paid", wrong, []);
    check("the balance sheet still explains everything", (await getBalanceSheet()).unexplainedPaisa, startUnexplained);
  });

  await section("T2. A color taken off the product since", async () => {
    const c = await newCustomer();
    const p = await newProduct(5, 100, [red.id, blue.id]);
    const id = await bill(c.id, [{ productId: p.id, colorId: blue.id, qty: 5, rateRs: 300 }]);
    must(await edit(p, { colorIds: [red.id] }));
    const offered = (await getReturnBills(c.id))[0] as { colors?: Record<string, { id: string }[]> };
    check("the form offers the bill's color", offered.colors?.[p.id]?.map((x) => x.id), [blue.id]);
    const back = (colorId: string, qty: number) => ({ customerId: c.id, invoiceId: id, items: [{ productId: p.id, colorId, qty, rateRs: 300 }] });
    check("the AI tool takes it", (await ai({ ...back(blue.id, 1), mode: "preview" })).error, undefined);
    check("so does the save, and the product has the color again", [(await createReturn(back(blue.id, 5))).ok, await stock(p.id, { colorId: blue.id }), await prisma.productColor.count({ where: { productId: p.id } })], [true, 5, 2]);
    check("with no bill, a color it doesn't have is refused", (await giveBack(c.id, [{ productId: (await newProduct(0, 1, [red.id])).id, colorId: blue.id, qty: 1, rateRs: 1 }], { confirmMoreThanSold: true })).ok, false);
    const q = await newProduct(5, 100, [red.id]);
    const was = await bill(c.id, [{ productId: q.id, colorId: red.id, qty: 5, rateRs: 300 }]);
    must(await edit(q));
    check("a product with no colors any more needs none", (await giveBack(c.id, [{ productId: q.id, qty: 5, rateRs: 300 }], { invoiceId: was })).ok, true);
  });

  await section("T3. Lowering a bill after its goods came back", async () => {
    const c = await newCustomer();
    const p = await newProduct(20, 100);
    const sale = (rateRs: number, qty = 10) => ({ customerId: c.id, items: [{ productId: p.id, qty, rateRs }], payments: [], confirmBelowCost: true });
    const id = await bill(c.id, sale(1000).items);
    must(await giveBack(c.id, [{ productId: p.id, qty: 5, rateRs: 1000 }], { invoiceId: id }));
    const change = async (x: object): Promise<Result> => editInvoice({ invoiceId: id, ...x });
    const no = await change(sale(400));
    check("below what was given back is refused, in plain words", [no.ok, no.error?.includes("already gave back Rs 5,000.00"), await owes(c.id)], [false, true, 5000]);
    check("so is a discount that does it", (await change({ ...sale(1000), discountRs: 6000 })).ok, false);
    check("down to it is fine", [(await change(sale(500))).ok, await owes(c.id)], [true, 0]);
    check("and up again", (await change(sale(900))).ok, true);
  });

  await section("T4, T9. Deleted products", async () => {
    const c = await newCustomer();
    const p = await newProduct(4, 100);
    const a = await bill(c.id, [{ productId: p.id, qty: 2, rateRs: 300 }]);
    const b = await bill(c.id, [{ productId: p.id, qty: 2, rateRs: 300 }]);
    const remove = () => deleteProduct(fd({ productId: p.id }));
    must(await remove());
    const offered = (await getReturnBills(c.id))[0] as { hidden?: { id: string }[] };
    check("the return form offers it for a bill that has it", offered.hidden?.map((x) => x.id), [p.id]);
    must(await giveBack(c.id, [{ productId: p.id, qty: 2, rateRs: 300 }], { invoiceId: b }));
    check("a return shows it again", [await isActive(p.id), await stock(p.id)], [true, 2]);
    must(await move(p.id, "ADJUST", -2));
    must(await remove());
    must(await voidBill(a));
    check("so does a void", [await isActive(p.id), await stock(p.id)], [true, 2]);

    const q = await newProduct(0, 100);
    await prisma.stockMovement.createMany({ data: [[shop.id, -5000], [store.id, 5000]].map(([l, x]) => ({ productId: q.id, locationId: String(l), type: "ADJUST" as const, qtyMilli: Number(x), unitCostPaisa: 100 })) });
    const no = await deleteProduct(fd({ productId: q.id }));
    check("−5 here and +5 there is not empty", [no.ok, await isActive(q.id), no.error?.includes(store.name)], [false, true, true]);
  });

  await section("T5. The same product added twice at once", async () => {
    let twins = 0;
    for (let i = 0; i < 6; i++) {
      const size = `${T} twin${i}`;
      await Promise.all([1, 2, 3].map(() => createProduct(fd({ categoryId: category.id, size, minStock: "0" }))));
      if ((await prisma.product.count({ where: { size } })) !== 1) twins++;
    }
    check("only one is made", twins, 0);
    let twice = 0;
    for (let i = 0; i < 8; i++) {
      const size = `${T} file${i}`;
      const sheet = { headers: ["category", "size", "stock"], rows: Array.from({ length: 30 }, (_, k) => ({ line: k + 2, cells: [category.name, `${size}-${k}`, "5"] })) };
      const r = await Promise.all([runImport(sheet, T), new Promise((z) => setTimeout(z, i * 6)).then(() => runImport(sheet, T))]);
      if ((await prisma.product.count({ where: { size: `${size}-0` } })) !== 1 || r.filter((x) => x.ok).length !== 1) twice++;
      if (i === 0) check("the second copy of a file is told there is nothing new", r.map((x) => (x.ok ? "ok" : x.error)).sort()[0].startsWith("Nothing new"), true);
    }
    check("nor is a file imported twice", twice, 0);
    const both = `${T} both`;
    await Promise.all([
      createProduct(fd({ categoryId: category.id, size: both, minStock: "0" })),
      runImport({ headers: ["category", "size"], rows: [{ line: 2, cells: [category.name, both] }] }, T),
    ]);
    check("nor by the form and a file together", await prisma.product.count({ where: { size: both } }), 1);
  });

  await section("T6, T7. Free samples coming back", async () => {
    const c = await newCustomer();
    const p = await newProduct(10, 100);
    const before = (await profit()).net;
    const id = await bill(c.id, [{ productId: p.id, qty: 5, rateRs: 0, isSample: true }]);
    must((await createPurchase(buy(p.id, 5, 500))) as Result);
    must(await giveBack(c.id, [{ productId: p.id, qty: 5, rateRs: 0 }], { invoiceId: id }));
    check("after the cost moved, they make no profit", (await profit()).net - before, 0);

    for (const samplesFirst of [true, false]) {
      const d = await newCustomer();
      const q = await newProduct(20, 100);
      const both = await bill(d.id, [{ productId: q.id, qty: 10, rateRs: 1000 }, { productId: q.id, qty: 2, rateRs: 0, isSample: true }], { discountRs: 1000 });
      const at = async (qty: number, rateRs = 900) => (await giveBack(d.id, [{ productId: q.id, qty, rateRs }], { invoiceId: both })).ok;
      const saved = samplesFirst ? [await at(2), await at(10)] : [await at(12)];
      check(samplesFirst ? "2 and then 10 at the filled-in rate" : "all 12 in one line", [saved.every(Boolean), await owes(d.id), await stock(q.id)], [true, 0, 20]);
    }
    const e = await newCustomer();
    const [x, y] = [await newProduct(20, 100), await newProduct(20, 100)];
    const two = await bill(e.id, [{ productId: x.id, qty: 10, rateRs: 1000 }, { productId: y.id, qty: 2, rateRs: 0, isSample: true }]);
    check("a product that was only a sample gives no credit", [(await giveBack(e.id, [{ productId: y.id, qty: 2, rateRs: 900 }], { invoiceId: two })).ok, (await giveBack(e.id, [{ productId: y.id, qty: 2, rateRs: 0 }], { invoiceId: two })).ok], [false, true]);
  });

  await section("T8. A return while the product is being changed", async () => {
    let stuck = 0, hidden = 0;
    for (let i = 0; i < 8; i++) {
      const c = await newCustomer();
      const [p, q] = [await newProduct(1, 100), await newProduct(1, 100)];
      const [a, b] = [await bill(c.id, [{ productId: p.id, qty: 1, rateRs: 200 }]), await bill(c.id, [{ productId: q.id, qty: 1, rateRs: 200 }])];
      const back = (productId: string, invoiceId: string) => giveBack(c.id, [{ productId, qty: 1, rateRs: 200 }], { invoiceId });
      await Promise.all([edit(p, { colorIds: [red.id] }), back(p.id, a)]);
      if ((await prisma.productColor.count({ where: { productId: p.id } })) && (await stock(p.id, { colorId: null }))) stuck++;
      await Promise.all([deleteProduct(fd({ productId: q.id })), back(q.id, b)]);
      if (!(await isActive(q.id)) && (await stock(q.id))) hidden++;
    }
    check("no stock is left in no color, or on a hidden product", { stuck, hidden }, { stuck: 0, hidden: 0 });
  });
} finally {
  const since = { gte: started };
  const products = (await prisma.product.findMany({ where: { OR: [{ category: { name: { startsWith: T } } }, { code: { startsWith: T } }] }, select: { id: true } })).map((p) => p.id);
  const customers = (await prisma.customer.findMany({ where: { name: { startsWith: T } }, select: { id: true } })).map((c) => c.id);
  const purchases = (await prisma.purchase.findMany({ where: { items: { some: { productId: { in: products } } } }, select: { id: true } })).map((p) => p.id);
  const notes = await prisma.creditNote.findMany({ where: { customerId: { in: customers } }, select: { id: true, number: true } });
  await prisma.moneyMovement.deleteMany({ where: { note: { in: notes.map((x) => `Refund on credit note #${x.number}`) }, date: since } });
  await prisma.stockMovement.deleteMany({ where: { productId: { in: products } } });
  await prisma.stockTransfer.deleteMany({ where: { username: T } });
  await prisma.creditNote.deleteMany({ where: { id: { in: notes.map((x) => x.id) } } });
  await prisma.invoice.deleteMany({ where: { customerId: { in: customers } } });
  await prisma.moneyMovement.deleteMany({ where: { purchaseId: { in: purchases } } });
  await prisma.purchase.deleteMany({ where: { id: { in: purchases } } });
  await prisma.product.deleteMany({ where: { id: { in: products } } });
  await prisma.productImport.deleteMany({ where: { username: T } });
  await prisma.category.deleteMany({ where: { name: { startsWith: T } } });
  await prisma.unit.deleteMany({ where: { name: { startsWith: T } } });
  await prisma.color.deleteMany({ where: { name: { startsWith: T } } });
  await prisma.location.deleteMany({ where: { name: { startsWith: T } } });
  await prisma.customer.deleteMany({ where: { id: { in: customers } } });
  await prisma.auditLog.deleteMany({ where: { username: T } });
  await prisma.mcpIdempotency.deleteMany({ where: { userId: user.id } });
  await prisma.user.delete({ where: { id: user.id } });
  await prisma.$disconnect();
}
console.log(failures ? `${failures} check(s) FAILED.` : "All checks passed.");
process.exit(failures ? 1 : 0);
