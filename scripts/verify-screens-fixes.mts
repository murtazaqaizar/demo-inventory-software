/**
 * The second round of form mistakes (January 2027) can't happen again: editing a
 * purchase or bill whose account, customer or product was hidden since quietly
 * saved another one in its place, an expense typed as "labour" made a second head,
 * and paying a supplier more than is owed asked nothing.
 *
 *   npm run verify:screens-fixes
 *
 * Opens the real pages and runs the real save actions. Writes its own records and
 * removes them at the end. LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

process.env.TZ = "Asia/Karachi"; // the shop's time, as the server sets it
const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:screens-fixes only runs against a local database. Set TEST_DATABASE_URL to one.");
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
const { createInvoice, editInvoice } = await import("../src/app/(app)/billing/actions.js");
const { createPurchase, updatePurchase } = await import("../src/app/(app)/purchases/actions.js");
const { saveQuotation } = await import("../src/app/(app)/quotations/actions.js");
const { createExpense } = await import("../src/app/(app)/expenses/actions.js");
const { recordSupplierPayment } = await import("../src/app/(app)/suppliers/actions.js");
const { createMcpServer } = await import("../src/lib/mcp/server.js");
const { runWithMcpActor } = await import("../src/lib/mcp/context.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const page = async (path: string, id: string) =>
  formOf(await (await import(`../src/app/(app)/${path}/page.js`)).default({ params: Promise.resolve({ id }) }));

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

const tag = `zz-sfix-${Date.now()}`;
const user = await prisma.user.create({ data: { name: tag, username: tag, passwordHash: "x", role: "OWNER" } });
signedIn.user = { id: user.id, name: user.name, username: user.username, role: "OWNER" };
const moneyBefore = (await prisma.moneyMovement.findMany({ select: { id: true } })).map((m) => m.id);
const bank = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "BANK" }, orderBy: { createdAt: "asc" } });


// The props the page gives its form (the element that gets the products list).
type Row = { id: string; name: string };
type FormProps = { products: Row[]; customers: Row[]; accounts: Row[]; initial?: { paidFromAccountId?: string } };
function formOf(node: unknown): FormProps {
  const find = (n: unknown): FormProps | null => {
    if (Array.isArray(n)) return n.map(find).find(Boolean) ?? null;
    const props = (n as { props?: FormProps & { children?: unknown } } | null)?.props;
    return !props ? null : props.products ? props : find(props.children);
  };
  return find(node)!;
}
const ids = (rows: Row[]) => rows.map((r) => r.id);
const inAccount = async (accountId: string) => ((await prisma.moneyMovement.aggregate({ where: { accountId }, _sum: { amountPaisa: true } }))._sum.amountPaisa ?? 0) / 100;
const account = (name: string) => prisma.moneyAccount.create({ data: { name: `${tag} ${name}`, kind: "BANK" } });
const show = (id: string, active: boolean) => prisma.moneyAccount.update({ where: { id }, data: { active } });

const customer = await prisma.customer.create({ data: { name: `${tag} customer` } });
const product = await prisma.product.create({ data: { code: tag, name: `${tag} item`, latestCostPaisa: 500_00 } });
const supplier = await prisma.supplier.create({ data: { name: `${tag} supplier` } });

try {
  await part("A purchase paid from an account that was hidden since (S1)", async () => {
    const used = await account("used");
    const other = await account("other");
    const form = { paidBy: "BANK", paidFromAccountId: used.id, items: [{ productId: product.id, qty: 50, unitCostRs: 500 }] };
    const { purchaseId } = must(await createPurchase(form));
    await show(used.id, false);
    const shown = await page("purchases/[id]/edit", String(purchaseId));
    check("the form still lists it, marked hidden", shown.accounts.find((a) => a.id === used.id)?.name, `${used.name} (hidden)`);
    // What the form sends: the account picked, or the first one when it isn't listed.
    const sent = ids(shown.accounts).includes(used.id) ? used.id : bank.id;
    const mainBefore = await inAccount(bank.id);
    must(await updatePurchase({ ...form, paidFromAccountId: sent, purchaseId, notes: "bilty" }));
    check("saving a note leaves the money where it was", [await inAccount(used.id), (await inAccount(bank.id)) - mainBefore], [-25000, 0]);
    check("another hidden account is still refused", await (async () => {
      await show(other.id, false);
      return (await updatePurchase({ ...form, paidFromAccountId: other.id, purchaseId })).ok;
    })(), false);
    check("so is a new purchase from it", (await createPurchase(form)).ok, false);
  });

  await part("A bill with money in an account that was hidden since (S7)", async () => {
    const used = await account("wallet");
    const cheque = { method: "CHEQUE", amountRs: 100, chequeNumber: tag, chequeBank: "HBL" };
    const input = {
      customerId: customer.id,
      items: [{ productId: product.id, qty: 1, rateRs: 1000 }, { description: `${tag} outside`, qty: 1, rateRs: 100, costRs: 60, costPaidFromId: used.id }],
      payments: [{ method: "ONLINE", amountRs: 300, accountId: used.id }, cheque],
    };
    const { invoiceId } = must(await createInvoice(input));
    await show(used.id, false);
    const shown = await page("billing/[id]/edit", String(invoiceId));
    check("the form lists it", ids(shown.accounts).includes(used.id), true);
    const more = { ...input, items: [{ productId: product.id, qty: 2, rateRs: 1000 }, input.items[1]] };
    check("the bill can still be corrected, cheque and all", (await editInvoice({ ...more, invoiceId })).ok, true);
    check("its money stays there", await inAccount(used.id), 240);
    const d = new Date(Date.now() - 2 * 86_400_000);
    await prisma.invoice.update({ where: { id: String(invoiceId) }, data: { createdAt: d, date: d } });
    const again = (await createInvoice({ ...more, replacesInvoiceId: invoiceId })) as Result;
    check("and re-issued", again.ok, true);
    check("with the money still there once", await inAccount(used.id), 240);
    check("a new bill can't use it", (await createInvoice({ ...input, payments: [input.payments[0]], items: [input.items[0]] })).ok, false);
  });

  await part("A document of a customer or product that was hidden since (S4)", async () => {
    const c = await prisma.customer.create({ data: { name: `${tag} gone` } });
    const p = await prisma.product.create({ data: { code: `${tag}-gone`, name: `${tag} gone`, latestCostPaisa: 1_00 } });
    await prisma.stockMovement.create({ data: { productId: p.id, type: "ADJUST", qtyMilli: 5000, reason: tag } });
    const items = [{ productId: p.id, qty: 1, rateRs: 10 }];
    const bill = String(must(await createInvoice({ customerId: c.id, items, payments: [{ method: "CASH", amountRs: 10 }] })).invoiceId);
    const quote = String(must(await saveQuotation({ customerId: c.id, items, payments: [] })).quotationId);
    await prisma.customer.update({ where: { id: c.id }, data: { active: false } });
    await prisma.product.update({ where: { id: p.id }, data: { active: false } });
    for (const [path, id] of [["billing/[id]/edit", bill], ["billing/[id]/reissue", bill], ["quotations/[id]/edit", quote], ["quotations/[id]/convert", quote]]) {
      const f = await page(path, id);
      check(`${path} has both, marked hidden`, [f.customers.find((x) => x.id === c.id)?.name, (f.products.find((x) => x.id === p.id) as { hidden?: boolean } | undefined)?.hidden], [`${c.name} (hidden)`, true]);
      check("and only its own", f.customers.filter((x) => x.name.endsWith("(hidden)")).length, 1);
    }
  });

  await part("An expense head typed in other capitals (S6)", async () => {
    must(await createExpense(fd({ category: " eLECTRICITY ", amountRs: "5", note: tag })));
    check("is filed under the shop's own spelling", (await prisma.expense.findFirstOrThrow({ where: { note: tag } })).category, "Electricity");
    check("an unknown head is refused", (await createExpense(fd({ category: "Nope", amountRs: "5", note: tag }))).ok, false);
    check("so is none", (await createExpense(fd({ amountRs: "5", note: tag }))).error, "Pick a head for the expense.");
  });

  await part("A credit purchase lowered below what was paid against it", async () => {
    const buy = (rs: number, extra: object = {}) => ({ paidBy: "CREDIT", supplierId: supplier.id, items: [{ productId: product.id, qty: 1, unitCostRs: rs }], ...extra });
    const purchaseId = String(must(await createPurchase(buy(1000))).purchaseId);
    must(await recordSupplierPayment(fd({ supplierId: supplier.id, amountRs: "400", [`purchase_${purchaseId}`]: "400" })));
    must(await recordSupplierPayment(fd({ supplierId: supplier.id, amountRs: "600", [`purchase_${purchaseId}`]: "600" })));
    must(await updatePurchase(buy(700, { purchaseId })));
    const links = async () => (await prisma.supplierPaymentAllocation.findMany({ where: { purchaseId }, orderBy: { entry: { date: "asc" } } })).map((a) => a.amountPaisa / 100);
    check("keeps only what it still needs, oldest payment first", await links(), [400, 300]);
    must(await updatePurchase(buy(300, { purchaseId })));
    check("and lets go of the rest", await links(), [300]);
    must(await updatePurchase(buy(1000, { purchaseId })));
    await prisma.supplierLedgerEntry.deleteMany({ where: { supplierId: supplier.id } });
  });

  await part("Paying a supplier more than is owed", async () => {
    must(await createPurchase({ paidBy: "CREDIT", supplierId: supplier.id, items: [{ productId: product.id, qty: 1, unitCostRs: 500 }] }));
    const pay = async (rs: number, extra: Record<string, string> = {}) => (await recordSupplierPayment(fd({ supplierId: supplier.id, amountRs: String(rs), ...extra }))) as Result;
    const asked = await pay(5000);
    check("is asked about first", [asked.ok, /Rs 4,500/.test(String(asked.overpay))], [false, true]);
    check("nothing is saved by asking", await prisma.supplierLedgerEntry.count({ where: { supplierId: supplier.id, direction: "PAYMENT" } }), 0);
    check("what is owed is not", (await pay(200)).ok, true);
    check("and a yes saves it", (await pay(5000, { confirmOverpay: "1" })).ok, true);

    const actor = { id: user.id, name: user.name, username: user.username, role: "OWNER" as const, access: { role: "OWNER" as const, permissions: [] }, scope: "mcp:read mcp:write", tokenId: tag };
    const server = createMcpServer(actor, "http://localhost:3000");
    const client = new Client({ name: "verify", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    const call = (extra: object) => runWithMcpActor(actor, async () => JSON.stringify(await client.callTool({ name: "record_supplier_payment", arguments: { supplierId: supplier.id, amountRs: 50, ...extra } })));
    check("the AI tool shows it", /You owe .* nothing/.test(await call({ mode: "preview" })), true);
    check("can't save without the yes", /confirmOverpay: true/.test(await call({ mode: "commit", idempotencyKey: `${tag}-key-1` })), true);
    await call({ mode: "commit", idempotencyKey: `${tag}-key-2`, confirmOverpay: true });
    check("and saves with it", await prisma.supplierLedgerEntry.count({ where: { supplierId: supplier.id, amountPaisa: 50_00 } }), 1);
    await client.close();
  });
} finally {
  const customers = (await prisma.customer.findMany({ where: { name: { startsWith: tag } }, select: { id: true } })).map((c) => c.id);
  const products = (await prisma.product.findMany({ where: { code: { startsWith: tag } }, select: { id: true } })).map((p) => p.id);
  // Nothing else writes money while this runs: it has a database of its own.
  await prisma.moneyMovement.deleteMany({ where: { id: { notIn: moneyBefore } } });
  await prisma.expense.deleteMany({ where: { note: tag } });
  await prisma.stockMovement.deleteMany({ where: { productId: { in: products } } });
  await prisma.quotation.deleteMany({ where: { customerId: { in: customers } } });
  await prisma.invoice.deleteMany({ where: { customerId: { in: customers } } });
  await prisma.cheque.deleteMany({ where: { number: tag } });
  await prisma.supplierLedgerEntry.deleteMany({ where: { OR: [{ supplierId: supplier.id }, { purchase: { items: { some: { productId: { in: products } } } } }] } });
  await prisma.purchase.deleteMany({ where: { items: { some: { productId: { in: products } } } } });
  await prisma.supplier.deleteMany({ where: { id: supplier.id } });
  await prisma.customerProductPrice.deleteMany({ where: { customerId: { in: customers } } });
  await prisma.customer.deleteMany({ where: { id: { in: customers } } });
  await prisma.product.deleteMany({ where: { id: { in: products } } });
  await prisma.moneyAccount.deleteMany({ where: { name: { startsWith: tag } } });
  await prisma.mcpIdempotency.deleteMany({ where: { userId: user.id } });
  await prisma.auditLog.deleteMany({ where: { userId: user.id } });
  await prisma.user.delete({ where: { id: user.id } });
  await prisma.$disconnect();
}
console.log(failures ? `${failures} check(s) FAILED.` : "All checks passed.");
process.exit(failures ? 1 : 0);
