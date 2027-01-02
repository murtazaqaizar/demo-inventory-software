/**
 * What the AI tools show before a save is what the save does, and taking an AI
 * change back never leaves stock or money wrong: previews (direction, color,
 * amounts, account), undo of returns and cheques, two saves at once, and a
 * changed opening balance that leaves a record.
 *
 *   npm run verify:aitools-fixes
 *
 * Calls the real AI tools and save actions, without a web server. Writes its own
 * records and removes them at the end. LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:aitools-fixes only runs against a local database. Set TEST_DATABASE_URL to one.");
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

const { applyAppTimeZone } = await import("../src/lib/timezone.js");
applyAppTimeZone();
const { prisma } = await import("../src/lib/prisma.js");
const { createMcpServer } = await import("../src/lib/mcp/server.js");
const { runWithMcpActor } = await import("../src/lib/mcp/context.js");
const { undoMcpAction } = await import("../src/lib/mcp/undo.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}

const tag = `zz-ai-${Date.now()}`;
const started = new Date();
const owner = await prisma.user.findFirstOrThrow({ where: { role: "OWNER" } });
signedIn.user = { id: owner.id, name: owner.name, username: owner.username, role: "OWNER" };
const actor = {
  id: owner.id,
  name: owner.name,
  username: owner.username,
  role: "OWNER" as const,
  access: { role: "OWNER" as const, permissions: [] },
  scope: "mcp:read mcp:write",
  tokenId: tag,
};

type Reply = Record<string, unknown> & { error?: string; visualCard?: string };
const server = createMcpServer(actor, "http://localhost:3000");
const client = new Client({ name: "verify", version: "1" });
const [serverEnd, clientEnd] = InMemoryTransport.createLinkedPair();
await server.connect(serverEnd);
await client.connect(clientEnd);
const call = (name: string, args: Record<string, unknown>): Promise<Reply> =>
  runWithMcpActor(actor, async () => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text?: string }[]).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    if (r.isError) return { error: text };
    try {
      return JSON.parse(text) as Reply;
    } catch {
      return { text };
    }
  });
let n = 0;
const preview = (name: string, args: object) => call(name, { ...args, mode: "preview" });
const commit = (name: string, args: object) => call(name, { ...args, mode: "commit", idempotencyKey: `${tag}-${n++}` });
const lastAction = (toolName: string) =>
  prisma.mcpIdempotency.findFirstOrThrow({ where: { toolName, userId: owner.id, key: { startsWith: tag } }, orderBy: { createdAt: "desc" } });
const undo = (id: string) => runWithMcpActor(actor, () => undoMcpAction(id, { id: owner.id, username: owner.username }));
const undoLast = async (toolName: string) => undo((await lastAction(toolName)).id);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const unit = await prisma.unit.findFirstOrThrow({ where: { short: "pcs" } });
const category = await prisma.category.create({ data: { name: tag, unitId: unit.id } });
const product = (size: string, colorIds: string[] = []) =>
  prisma.product.create({
    data: { code: `${tag}-${size}`, name: tag, size, categoryId: category.id, latestCostPaisa: 100_00, colors: { create: colorIds.map((colorId) => ({ colorId })) } },
  });
const stock = async (productId: string) => (await prisma.stockMovement.aggregate({ where: { productId }, _sum: { qtyMilli: true } }))._sum.qtyMilli ?? 0;
const black = await prisma.color.create({ data: { name: `${tag} Black`, hex: "#000000" } });
const blue = await prisma.color.create({ data: { name: `${tag} Blue`, hex: "#0000ff" } });
const godown = await prisma.location.create({ data: { name: `${tag} Godown` } });
const till = await prisma.moneyAccount.create({ data: { name: `${tag} till`, kind: "CASH" } });
const hidden = await prisma.moneyAccount.create({ data: { name: `${tag} hidden`, kind: "BANK", active: false } });
const balanceOf = async (accountId: string) => (await prisma.moneyMovement.aggregate({ where: { accountId }, _sum: { amountPaisa: true } }))._sum.amountPaisa ?? 0;
const customer = await prisma.customer.create({ data: { name: tag, openingBalancePaisa: 500_00 } });
const other = await prisma.customer.create({ data: { name: `${tag} other` } });
const supplier = await prisma.supplier.create({ data: { name: tag } });
const custom = (rateRs: number) => ({ description: `${tag} item`, qty: 1, rateRs, costRs: 1 });
const back = (productId: string, ...qtys: number[]) =>
  commit("create_return", { customerId: customer.id, confirmMoreThanSold: true, items: qtys.map((qty) => ({ productId, qty, rateRs: 10 })) });

try {
  console.log("Taking back an AI return");
  {
    const p = await product("A");
    await back(p.id, 3, 3);
    await commit("adjust_stock", { productId: p.id, qty: -3, reason: "sold" });
    const u = await undoLast("create_return");
    check("one item on two lines, part of it gone: refused, stock stays", [u.ok, await stock(p.id)], [false, 3000]);

    const whole = await product("B");
    await back(whole.id, 3, 3);
    check("nothing gone: both lines come back out", [(await undoLast("create_return")).ok, await stock(whole.id)], [true, 0]);

    const short = await product("C");
    await prisma.stockMovement.create({ data: { productId: short.id, type: "ADJUST", qtyMilli: -2000, reason: tag } });
    await back(short.id, 5);
    check("stock was already below zero: goes back to where it was", [(await undoLast("create_return")).ok, await stock(short.id)], [true, -2000]);
    await back(short.id, 5);
    await commit("adjust_stock", { productId: short.id, qty: -2, reason: "sold" });
    check("but no lower than that", [(await undoLast("create_return")).ok, await stock(short.id)], [false, 1000]);
  }

  console.log("Undo while someone else changes the same record");
  {
    await commit("record_cheque", { number: `${tag}-1`, bank: "HBL", amountRs: 1000, direction: "ISSUED" });
    const row = await lastAction("record_cheque");
    let undoing: ReturnType<typeof undo> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.cheque.update({ where: { id: row.entityId! }, data: { status: "CLEARED", clearedAt: new Date() } });
      undoing = undo(row.id);
      await wait(600);
    });
    check("a cheque being cleared is not deleted", [(await undoing!).ok, await prisma.cheque.count({ where: { id: row.entityId! } })], [false, 1]);
    check("and its undo can be tried again", (await prisma.mcpIdempotency.findUniqueOrThrow({ where: { id: row.id } })).undoneAt, null);

    const q = await commit("create_quotation", { customerId: customer.id, items: [custom(50)] });
    const qRow = await lastAction("create_quotation");
    await prisma.$transaction(async (tx) => {
      await tx.quotation.update({ where: { id: String(q.quotationId) }, data: { status: "REJECTED" } });
      undoing = undo(qRow.id);
      await wait(600);
    });
    check("nor a quotation being closed", [(await undoing!).ok, await prisma.quotation.count({ where: { id: String(q.quotationId) } })], [false, 1]);

    await commit("create_purchase_order", { vendorName: tag, lines: [{ description: "x", qty: 1, rateRs: 1 }] });
    const poRow = await lastAction("create_purchase_order");
    await prisma.$transaction(async (tx) => {
      await tx.purchaseOrder.update({ where: { id: poRow.entityId! }, data: { status: "CANCELLED" } });
      undoing = undo(poRow.id);
      await wait(600);
    });
    check("nor a purchase order", [(await undoing!).ok, await prisma.purchaseOrder.count({ where: { id: poRow.entityId! } })], [false, 1]);
  }

  console.log("Two saves of the same amount at once");
  {
    const pairs: [string, () => object][] = [
      ["record_expense", () => ({ category: "Water", amountRs: 12, accountId: till.id, note: tag })],
      ["record_customer_payment", () => ({ customerId: customer.id, amountRs: 11, method: "CASH", accountId: till.id })],
      ["record_supplier_payment", () => ({ supplierId: supplier.id, amountRs: 13, method: "CASH", accountId: till.id, confirmOverpay: true })],
    ];
    for (const [tool, args] of pairs) {
      const ids: (string | null)[] = [];
      let errors = 0;
      for (let i = 0; i < 6; i++) {
        const replies = await Promise.all([commit(tool, args()), commit(tool, args())]);
        errors += replies.filter((r) => r.error).length;
      }
      for (const r of await prisma.mcpIdempotency.findMany({ where: { toolName: tool, key: { startsWith: tag } } })) ids.push(r.entityId);
      check(`${tool}: each AI action points at its own record`, [errors, ids.length, new Set(ids).size], [0, 12, 12]);
    }
    const before = await balanceOf(till.id);
    for (const r of await prisma.mcpIdempotency.findMany({ where: { toolName: "record_expense", key: { startsWith: tag } } })) await undo(r.id);
    check("so every one of the expenses can be taken back", (await balanceOf(till.id)) - before, 12 * 12_00);
    await commit("create_customer", { name: `${tag} new` });
    await commit("create_supplier", { name: `${tag} new` });
    await commit("create_product", { categoryId: category.id, size: "New" });
    const made = [(await lastAction("create_customer")).entityId, (await lastAction("create_supplier")).entityId, (await lastAction("create_product")).entityId];
    check("new customer, supplier and product are tracked too", [
      (await prisma.customer.findUnique({ where: { id: made[0] ?? "" } }))?.name,
      (await prisma.supplier.findUnique({ where: { id: made[1] ?? "" } }))?.name,
      (await prisma.product.findUnique({ where: { id: made[2] ?? "" } }))?.size,
    ], [`${tag} new`, `${tag} new`, "New"]);
  }

  console.log("Stock adjustment preview");
  {
    const p = await product("D", [black.id, blue.id]);
    const base = { productId: p.id, colorId: blue.id, locationId: godown.id, reason: tag };
    await commit("adjust_stock", { ...base, qty: 20 });
    const sample = { ...base, kind: "SAMPLE_OUT", qty: 5 };
    const seen = await preview("adjust_stock", sample);
    check("a sample shows as going out", /Quantity:\*\* -5/.test(seen.visualCard ?? ""), true);
    check("with its color and location", [seen.visualCard?.includes(blue.name), seen.visualCard?.includes(godown.name)], [true, true]);
    await commit("adjust_stock", sample);
    check("and that is what is saved", await stock(p.id), 15000);
    check("a return shows as coming in", /Quantity:\*\* \+5/.test((await preview("adjust_stock", { ...base, kind: "RETURN_IN", qty: 5 })).visualCard ?? ""), true);
    check("an unknown location is refused before saving", Boolean((await preview("adjust_stock", { ...base, locationId: "nope", qty: 1 })).error), true);

    console.log("Colors and amounts in the other previews");
    const items = [black, blue].map((c) => ({ productId: p.id, colorId: c.id, qty: 10 }));
    await commit("adjust_stock", { productId: p.id, colorId: black.id, qty: 50, reason: tag });
    await commit("adjust_stock", { productId: p.id, colorId: blue.id, qty: 50, reason: tag });
    const both = (r: Reply) => [r.visualCard?.includes(black.name) ?? false, r.visualCard?.includes(blue.name) ?? false];
    const buy = await preview("create_purchase", { paidBy: "CREDIT", supplierId: supplier.id, freightRs: 100, items: items.map((i) => ({ ...i, unitCostRs: 500 })) });
    check("purchase names the colors", both(buy), [true, true]);
    check("and its Amount is the line total", /10 pcs \| Rs 500\.00 \| Rs 5,000\.00/.test(buy.visualCard ?? ""), true);
    check("return names the colors", both(await preview("create_return", { customerId: customer.id, items: items.map((i) => ({ ...i, rateRs: 1 })) })), [true, true]);
    check("stock transfer names the colors", both(await preview("create_stock_transfer", { fromLocationId: "loc_shop", toLocationId: godown.id, items })), [true, true]);
    check("purchase order names the colors", both(await preview("create_purchase_order", { vendorName: tag, lines: items.map((i) => ({ ...i, description: "disc", rateRs: 1 })) })), [true, true]);
    await commit("create_return", { customerId: customer.id, confirmMoreThanSold: true, items: [{ productId: p.id, colorId: blue.id, qty: 1, rateRs: 1 }] });
    check("the list of returns names the color", JSON.stringify(await call("list_returns", { customerId: customer.id, limit: 1 })).includes(blue.name), true);
  }

  console.log("Accounts");
  {
    const t = { fromAccountId: till.id, toAccountId: hidden.id, amountRs: 50 };
    check("a transfer into a hidden account is refused in the preview", Boolean((await preview("cash_bank_transfer", t)).error), true);
    const q = await prisma.cheque.create({ data: { number: `${tag}-9`, bank: "HBL", amountPaisa: 100, chequeDate: new Date(), direction: "ISSUED" } });
    const named = await preview("set_cheque_status", { chequeId: q.id, status: "CLEARED" });
    const account = (named.summary as { account?: string } | undefined)?.account ?? "";
    check("clearing a cheque names the account", await prisma.moneyAccount.count({ where: { name: account } }), 1);
  }

  console.log("Changing what a customer owes");
  {
    const change = { customerId: customer.id, name: customer.name, openingBalanceRs: 900 };
    const opening = async () => (await prisma.customer.findUniqueOrThrow({ where: { id: customer.id } })).openingBalancePaisa;
    const asked = await call("edit_customer", change);
    check("is shown first, old and new", [await opening(), /Rs 500\.00 → Rs 900\.00/.test(asked.visualCard ?? "")], [500_00, true]);
    check("can't be saved without a key", Boolean((await call("edit_customer", { ...change, mode: "commit" })).error), true);
    const key = { ...change, mode: "commit", idempotencyKey: `${tag}-edit-1` };
    await call("edit_customer", key);
    check("then saves", await opening(), 900_00);
    check("and is listed in AI Activity", await prisma.mcpIdempotency.count({ where: { toolName: "edit_customer", entityId: customer.id, key: `${tag}-edit-1` } }), 1);
    await prisma.customer.update({ where: { id: customer.id }, data: { openingBalancePaisa: 700_00 } });
    await call("edit_customer", key);
    check("the same request again changes nothing", await opening(), 700_00);
    const renamed = await call("edit_customer", { customerId: customer.id, name: customer.name, phone: "0300" });
    check("a name or phone still saves straight away", [renamed.ok, (await prisma.customer.findUniqueOrThrow({ where: { id: customer.id } })).phone], [true, "0300"]);
    check("unless a preview was asked for", [
      Boolean((await call("edit_customer", { customerId: customer.id, name: customer.name, phone: "0301", mode: "preview" })).visualCard),
      (await prisma.customer.findUniqueOrThrow({ where: { id: customer.id } })).phone,
    ], [true, "0300"]);
  }

  console.log("Quotation of another customer");
  {
    const q = await commit("create_quotation", { customerId: customer.id, items: [custom(60)] });
    const bill = { quotationId: q.quotationId, items: [custom(60)] };
    const asked = await preview("create_invoice", { ...bill, customerId: other.id });
    check("billing it to someone else asks first", JSON.stringify(asked).includes(`was made for ${customer.name}`), true);
    check("and isn't saved without the answer", Boolean((await commit("create_invoice", { ...bill, customerId: other.id })).error), true);
    check("its own customer is fine", (await preview("create_invoice", { ...bill, customerId: customer.id })).readyToCommit, true);
  }

  console.log("Undo of a new customer who already has a bill");
  {
    await commit("create_customer", { name: `${tag} owes` });
    const row = await lastAction("create_customer");
    await commit("create_invoice", { customerId: row.entityId, items: [custom(100)] });
    const u = await undo(row.id);
    const there = await prisma.customer.findUnique({ where: { id: row.entityId! } });
    // Never "removed" while they still owe.
    check("is refused, and they stay on the list", [u.ok, there?.active], [false, true]);
    await commit("create_customer", { name: `${tag} unused` });
    check("one with nothing on it really goes", await undoLast("create_customer"), { ok: true, note: "Customer removed." });

    const withOpening = () => commit("create_customer", { name: `${tag} opening`, openingBalanceRs: 250 });
    await withOpening();
    const gone = await lastAction("create_customer");
    check("so does one with only an opening balance", [(await undo(gone.id)).ok, await prisma.customer.count({ where: { id: gone.entityId! } })], [true, 0]);
    await withOpening();
    const paid = await lastAction("create_customer");
    await prisma.payment.create({ data: { customerId: paid.entityId!, amountPaisa: 250_00, method: "CASH" } });
    const no = await undo(paid.id);
    check("but not once they have paid, and it says why", [
      !no.ok && no.error.includes("has payments on record"),
      (await prisma.customer.findUniqueOrThrow({ where: { id: paid.entityId! } })).openingBalancePaisa,
      (await prisma.mcpIdempotency.findUniqueOrThrow({ where: { id: paid.id } })).undoneAt,
    ], [true, 250_00, null]);
  }

  console.log("Previews refuse what the save would refuse");
  {
    const refused = async (tool: string, args: Record<string, unknown>) => Boolean((await preview(tool, args)).error);
    const p = await product("E", []);
    await commit("adjust_stock", { productId: p.id, qty: 5, reason: tag });
    check("taking out more stock than there is", await refused("adjust_stock", { productId: p.id, qty: -6, reason: tag }), true);
    check("a bigger sample than there is", await refused("adjust_stock", { productId: p.id, kind: "SAMPLE_OUT", qty: 6, reason: tag }), true);
    check("all of it is fine", await refused("adjust_stock", { productId: p.id, qty: -5, reason: tag }), false);

    const buyer = await prisma.customer.create({ data: { name: `${tag} buyer` } });
    const sold = await commit("create_invoice", { customerId: buyer.id, items: [custom(100)] });
    const back = { customerId: buyer.id, invoiceId: sold.invoiceId };
    const line = { description: custom(100).description, qty: 1 };
    check("a return giving back more than the bill charged", await refused("create_return", { ...back, items: [{ ...line, rateRs: 150 }] }), true);
    check("a custom item that isn't on the bill", await refused("create_return", { ...back, items: [{ description: `${tag} other thing`, qty: 1, rateRs: 1 }] }), true);
    check("what the bill has is fine", await refused("create_return", { ...back, items: [{ ...line, rateRs: 100 }] }), false);

    const cheque = { customerId: customer.id, amountRs: 77, method: "CHEQUE", chequeNumber: `${tag}-77`, chequeBank: "HBL" };
    await commit("record_customer_payment", cheque);
    check("the same cheque a second time", await refused("record_customer_payment", cheque), true);

    await prisma.customer.create({ data: { name: `${tag} 50mm` } });
    check("a name with % in it is not taken for another", JSON.stringify(await preview("create_customer", { name: `${tag} 50%` })).includes("already exists"), false);
  }

  console.log("Stock left in no color, and on hidden products");
  {
    const p = await product("F", [blue.id]);
    const move = { fromLocationId: "loc_shop", toLocationId: godown.id, items: [{ productId: p.id, qty: 2 }] };
    check("with none there, a transfer asks for the color", Boolean((await preview("create_stock_transfer", move)).error), true);
    await prisma.stockMovement.create({ data: { productId: p.id, type: "ADJUST", qtyMilli: 3000, locationId: "loc_shop", reason: tag } });
    check("when there is some, it can be moved as it is", (await preview("create_stock_transfer", move)).readyToCommit, true);
    check("and that saves", [(await commit("create_stock_transfer", move)).error, await stock(p.id)], [undefined, 3000]);

    const value = async () => (await call("get_stock_summary", {})).totalValuation as { paisa: number };
    const before = await value();
    await prisma.product.update({ where: { id: p.id }, data: { active: false } });
    check("hiding a product that holds stock leaves the stock value as it was", (await value()).paisa, before.paisa);
  }

  console.log("The ledger picture");
  {
    const day = (i: number) => new Date(Date.now() - (40 - i) * 86_400_000);
    for (let i = 0; i < 16; i++) {
      await prisma.invoice.create({
        data: { customerId: other.id, createdById: owner.id, date: day(i), items: { create: [{ description: tag, qtyMilli: 1000, ratePaisa: 100_00, unitCostPaisa: 0 }] } },
      });
    }
    for (let i = 0; i < 14; i++) await prisma.payment.create({ data: { customerId: other.id, amountPaisa: 10_00, method: "CASH", date: day(20 + i) } });
    const cut = await call("get_customer_ledger_image", { customerId: other.id });
    check("says when it doesn't show everything", String(cut.notAllShown ?? "").includes("12 of 16 bills and 22 of 30"), true);
    check("and says nothing when it does", (await call("get_customer_ledger_image", { customerId: customer.id, from: "2020-01-01", to: "2020-01-02" })).error, undefined);
  }

  console.log("The AI Activity page");
  {
    const page = readFileSync(new URL("../src/app/(app)/ai-activity/page.tsx", import.meta.url), "utf8");
    check("a new action that can't be undone isn't called old", page.includes("Can't be undone here"), true);
  }
} catch (e) {
  failures++;
  console.error("  FAIL  stopped:", e);
} finally {
  const mine = { startsWith: tag };
  const customers = (await prisma.customer.findMany({ where: { name: mine }, select: { id: true } })).map((c) => c.id);
  const suppliers = (await prisma.supplier.findMany({ where: { name: mine }, select: { id: true } })).map((s) => s.id);
  const products = (await prisma.product.findMany({ where: { name: mine }, select: { id: true } })).map((p) => p.id);
  const accounts = [till.id, hidden.id];
  await prisma.moneyMovement.deleteMany({ where: { OR: [{ accountId: { in: accounts } }, { note: { contains: tag } }] } });
  await prisma.stockMovement.deleteMany({ where: { productId: { in: products } } });
  await prisma.stockTransfer.deleteMany({ where: { toLocationId: godown.id } });
  await prisma.creditNote.deleteMany({ where: { customerId: { in: customers } } });
  await prisma.quotation.deleteMany({ where: { customerId: { in: customers } } });
  await prisma.payment.deleteMany({ where: { customerId: { in: customers } } });
  await prisma.invoice.deleteMany({ where: { customerId: { in: customers } } });
  await prisma.cheque.deleteMany({ where: { number: mine } });
  await prisma.expense.deleteMany({ where: { paidFromId: { in: accounts } } });
  await prisma.supplierLedgerEntry.deleteMany({ where: { supplierId: { in: suppliers } } });
  await prisma.purchaseOrder.deleteMany({ where: { vendorName: mine } });
  await prisma.customer.deleteMany({ where: { id: { in: customers } } });
  await prisma.supplier.deleteMany({ where: { id: { in: suppliers } } });
  await prisma.product.deleteMany({ where: { id: { in: products } } });
  await prisma.category.deleteMany({ where: { name: mine } });
  await prisma.color.deleteMany({ where: { name: mine } });
  await prisma.location.deleteMany({ where: { name: mine } });
  await prisma.moneyAccount.deleteMany({ where: { id: { in: accounts } } });
  await prisma.mcpIdempotency.deleteMany({ where: { key: mine } });
  await prisma.auditLog.deleteMany({ where: { createdAt: { gte: started }, userId: owner.id } });
  await prisma.$disconnect();
}
console.log(failures ? `${failures} check(s) FAILED.` : "All checks passed.");
process.exit(failures ? 1 : 0);
