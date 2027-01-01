/**
 * Website orders, logins, the dashboard and the downloads: faults found in the
 * January 2027 bug hunt stay fixed.
 *
 *   npx tsx scripts/verify-access-fixes.mts
 *
 * Runs the real save actions, pages and downloads with the real permission checks;
 * only the sign-in cookie is stood in for. Writes its own records and removes them
 * at the end. LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import bcrypt from "bcryptjs";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:access-fixes only runs against a local database. Set TEST_DATABASE_URL to one.");
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.DIRECT_URL = url;
process.env.AUTH_SECRET ??= randomBytes(24).toString("hex");
process.env.TZ = "Asia/Karachi"; // as src/instrumentation.ts does

// Who the next request is signed in as. Everything after that (src/lib/guards.ts) is real.
const browser: { user?: object } = {};
(globalThis as Record<string, unknown>).__accessBrowser = browser;
const STUBS: Record<string, string> = { "@/auth": "./access-auth-stub.cjs", "next/cache": "./next-cache-stub.cjs" };
registerHooks({
  resolve: (specifier, context, next) =>
    STUBS[specifier]
      ? { url: new URL(STUBS[specifier], import.meta.url).href, format: "commonjs", shortCircuit: true }
      : next(specifier, context),
});

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
// The pages are compiled for the old JSX call here, which looks for React by name.
(globalThis as Record<string, unknown>).React = await import("react");
const { prisma } = await import("../src/lib/prisma.js");
const { passwordStamp, checkPassword } = await import("../src/lib/login-guard.js");
const { createInvoice } = await import("../src/app/(app)/billing/actions.js");
const { setChequeStatus } = await import("../src/app/(app)/cheques/actions.js");
const { recordMovement } = await import("../src/app/(app)/products/actions.js");
const { addCustomerFromOrder, linkBill } = await import("../src/app/(app)/online-orders/actions.js");
const { toggleUserActive } = await import("../src/app/(app)/users/actions.js");
const { cashToCome } = await import("../src/lib/website/money.js");
const { loadMatches, loadTallied, waitingByProduct } = await import("../src/lib/website/orders.js");
const { orderSeed } = await import("../src/lib/website/bill-seed.js");
const { saveOrders } = await import("../src/lib/website/sync.js");
const { productLabel } = await import("../src/lib/product-label.js");
const { getBalanceSheet } = await import("../src/lib/balance-sheet.js");
const { GET: download } = await import("../src/app/api/export/[type]/route.js");
const { default: BillFromOrderPage } = await import("../src/app/(app)/online-orders/[ref]/bill/page.js");
const { default: DashboardPage } = await import("../src/app/(app)/page.js");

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

const TAG = `ZZACC${randomBytes(3).toString("hex")}`;
type User = Awaited<ReturnType<typeof makeUser>>;
const makeUser = (name: string, over: object = {}) =>
  prisma.user.create({ data: { name: `${TAG} ${name}`, username: `${TAG}-${name}`.toLowerCase(), passwordHash: `${TAG}-${name}`, role: "OWNER", ...over } });
const signIn = (u: User) => {
  browser.user = { id: u.id, name: u.name, username: u.username, role: u.role, passwordStamp: passwordStamp(u.passwordHash) };
};
/** Starts an action as someone: the cookie is read at once, before the next one starts. */
const as = <T,>(u: User, fn: () => Promise<T>) => {
  signIn(u);
  return fn();
};

let n = 0;
const makeProduct = async (over: object = {}, qty = 10) => {
  n++;
  const p = await prisma.product.create({ data: { code: `${TAG}-${n}`, name: `${TAG} item ${n}`, latestCostPaisa: 50_000, ...over } });
  if (qty) {
    const r = await recordMovement(fd({ productId: p.id, kind: "ADJUST", qty: String(qty) }));
    if (!r.ok) throw new Error(JSON.stringify(r));
  }
  return p;
};
const makeCustomer = () => prisma.customer.create({ data: { name: `${TAG} customer ${++n}` } });
type Order = Parameters<typeof saveOrders>[0][number];
const refs: string[] = [];
let refNo = 1000 + Math.floor(Math.random() * 8000);
const makeOrder = async (items: Order["items"], over: Partial<Order> = {}) => {
  const total = items.reduce((s, i) => s + i.qty * i.unitPricePaisa, 0);
  const now = new Date().toISOString();
  const o: Order = {
    ref: `ABS-1998-${refNo++}`, status: "CONFIRMED", fulfilment: "DELIVERY", payment: "COD", customerName: `${TAG} web ${refNo}`, customerPhone: `0399${1_000_000 + refNo}`,
    city: "Karachi", address: "Test", note: "", subtotalPaisa: total, shippingPaisa: 0, totalPaisa: total, discountPaisa: 0, paidPaisa: 0, refundedPaisa: 0,
    courier: "", tracking: "", placedAt: now, updatedAt: now, items, slips: [], ...over,
  };
  refs.push(o.ref);
  await saveOrders([o]);
  return o;
};
const item = (code: string, brand: string, model: string, qty: number, rs = 1000, name = "thing") => ({ code: `${TAG}-${code}`, brand, model, name, qty, unitPricePaisa: rs * 100 });
const match = (code: string, brand: string, model: string, productId: string) =>
  prisma.websiteProduct.create({ data: { code: `${TAG}-${code}`, brand, model, name: "thing", pricePaisa: 100_000, stockQty: 5, isOnline: true, seenAt: new Date(), productId } });
// What the "Make the bill" page fills in.
const fillIn = async (ref: string, customerId: string) => {
  const [{ order, bills }] = await loadTallied({ ref });
  const products = await prisma.product.findMany({ where: { active: true }, include: { category: { select: { unit: true } }, colors: { select: { color: true } } } });
  return orderSeed(order, bills, await loadMatches(order.items.map((i) => i.code)), products as never, customerId, "2026-12-31");
};
type Seed = Awaited<ReturnType<typeof fillIn>>;
type Saved = { ok: boolean; error?: string; invoiceId?: string; number?: number; websiteWarning?: string };
const saveBill = (s: Seed, over: object = {}) =>
  createInvoice({
    customerId: s.customerId,
    websiteRef: s.websiteRef,
    confirmBelowCost: true,
    items: s.lines.map((l) => ({ productId: l.productId ?? undefined, colorId: l.colorId ?? undefined, description: l.description ?? undefined, qty: l.qty, rateRs: l.rateRs })),
    ...over,
  }) as Promise<Saved>;
const tallyOf = async (ref: string) => {
  const [{ tally }] = await loadTallied({ ref });
  return [tally.state, tally.conflicts.map((c) => c.kind)];
};
const csv = async (type: string) => (await download(new Request("http://localhost/"), { params: Promise.resolve({ type }) })).text();

// Logins this script did not make are switched back as they were.
const owners = await prisma.user.findMany({ where: { role: "OWNER", active: true }, select: { id: true } });
const owner = await makeUser("owner");
const colorIds: string[] = [];
signIn(owner);

try {
  console.log("Website order: the bill and the tally");
  {
    const c = await makeCustomer();
    const p = await makeProduct({ name: `${TAG} Chakki` }, 1);
    await match("W1", "MAKITA", "ZX900", p.id);
    const o = await makeOrder([item("W1", "MAKITA", "ZX900", 3)]);
    const s = await fillIn(o.ref, c.id);
    // The button "Use what's in stock + add the rest from outside" (splitFromOutside).
    const split = { ...s, lines: [{ ...s.lines[0], qty: 1 }, { ...s.lines[0], productId: null, description: `${productLabel(p)} (from outside)`, qty: 2 }] };
    check("1 from stock and 2 from outside saves", (await saveBill(split)).ok, true);
    check("and matches the order of 3", await tallyOf(o.ref), ["MATCH", []]);
    check("nothing is kept back from the website for it", (await waitingByProduct()).get(p.id) ?? 0, 0);
    check("nothing is left to bill", (await fillIn(o.ref, c.id)).lines.length, 0);
  }
  {
    const c = await makeCustomer();
    const color = await prisma.color.create({ data: { name: `${TAG} red`, hex: "#ff0000" } });
    colorIds.push(color.id);
    const p = await makeProduct({ name: `${TAG} Pipe`, colors: { create: [{ colorId: color.id }] } }, 0);
    await match("W2", "LOCAL", "PX100", p.id);
    const o = await makeOrder([item("W2", "LOCAL", "PX100", 2)]);
    const s = await fillIn(o.ref, c.id);
    await saveBill({ ...s, lines: [{ ...s.lines[0], productId: null, colorId: null, description: `${productLabel(p, color.name)} (from outside)` }] });
    check("a color bought wholly from outside matches too", await tallyOf(o.ref), ["MATCH", []]);
    const other = await makeOrder([item("W2", "LOCAL", "PX100", 2)]);
    await saveBill({ ...s, websiteRef: other.ref, lines: [{ ...s.lines[0], productId: null, colorId: null, description: `${TAG} Another thing (from outside)` }] });
    check("something else from outside is still a difference", (await tallyOf(other.ref))[0], "DIFF");
  }
  {
    const c = await makeCustomer();
    const o = await makeOrder([item("7001", "BOSCH", "GBH 2-26", 1), item("7002", "BOSCH", "GBH 2-26 DRE", 2, 2000)]);
    const s = await fillIn(o.ref, c.id);
    await saveBill(s);
    check("two models with nearly the same name", await tallyOf(o.ref), ["MATCH", []]);
    const byName = await makeOrder([item("7003", "BOSCH", "GBH 2-26", 1), item("7004", "BOSCH", "GBH 2-26 DRE", 2, 2000)]);
    await saveBill({ ...s, websiteRef: byName.ref, lines: [{ ...s.lines[1], description: "Bosch GBH 2-26 DRE drill" }, { ...s.lines[0], description: "Bosch GBH 2-26 drill" }] });
    check("also when staff typed the names without codes", await tallyOf(byName.ref), ["MATCH", []]);
  }
  {
    const c = await makeCustomer();
    const o = await makeOrder([item("7101", "GENERIC", "DH-2IN", 1, 1000, "Delivery hose 2 inch")], { shippingPaisa: 20_000, totalPaisa: 120_000 });
    await saveBill(await fillIn(o.ref, c.id));
    check("a delivery hose is goods, and the delivery charge is still found", await tallyOf(o.ref), ["MATCH", []]);
  }

  console.log("Money still to come from couriers");
  {
    const c = await makeCustomer();
    const p = await makeProduct();
    await match("W3", "X", "Y123", p.id);
    const o = await makeOrder([item("W3", "X", "Y123", 1)]);
    const b = await saveBill(await fillIn(o.ref, c.id), { payments: [{ method: "CHEQUE", amountRs: 1000, chequeNumber: TAG, chequeBank: "B", chequeDate: "2026-12-31" }] });
    const owed = async () => (await cashToCome()).filter((x) => x.ref === o.ref).map((x) => x.owingPaisa);
    check("a cheque in hand counts as paid", await owed(), []);
    const paid = await prisma.invoicePayment.findFirstOrThrow({ where: { invoiceId: b.invoiceId } });
    await setChequeStatus(fd({ chequeId: paid.chequeId!, status: "BOUNCED" }));
    check("a bounced one is owed again", await owed(), [100_000]);
  }

  console.log("The bill page of a website order");
  {
    const o = await makeOrder([item("7201", "A", "AB77", 1)]);
    type Node = { props?: Record<string, unknown> & { children?: unknown } };
    const find = (x: unknown): Record<string, unknown> | undefined => {
      if (Array.isArray(x)) return x.map(find).find(Boolean);
      const props = (x as Node | null)?.props;
      if (!props) return undefined;
      return "fromWebsite" in props ? props : find(props.children);
    };
    const form = async () => find(await BillFromOrderPage({ params: Promise.resolve({ ref: o.ref }) }))!;
    const forOwner = await form();
    check("the owner can sell past stock, and pick the account", [forOwner.isOwner, ((forOwner.accounts as unknown[]) ?? []).length > 0], [true, true]);
    const staff = await makeUser("biller", { role: "STAFF", permissions: ["billing", "billMake", "onlineOrders", "onlineTally"] });
    const forStaff = await as(staff, form);
    check("staff can pick the account, not sell past stock", [forStaff.isOwner, ((forStaff.accounts as unknown[]) ?? []).length > 0], [false, true]);
    signIn(owner);
  }

  console.log("Two people at once");
  {
    const o = await makeOrder([item("7301", "A", "AC77", 1)]);
    await Promise.all([addCustomerFromOrder(o.ref), addCustomerFromOrder(o.ref)]);
    check("the same customer is added once", await prisma.customer.count({ where: { phone: o.customerPhone } }), 1);

    const c = await makeCustomer();
    const plain = async () => (await createInvoice({ customerId: c.id, items: [{ description: `${TAG} x`, qty: 1, rateRs: 1000 }] })) as Saved;
    const [b1, b2] = [await plain(), await plain()];
    const r = await Promise.all([linkBill(o.ref, b1.number!), linkBill(o.ref, b2.number!)]);
    check("two bills linked to one order: one links, the other asks", [r.filter((x) => x.ok).length, r.filter((x) => x.confirm).length], [1, 1]);
    const left = r[0].ok ? b2 : b1;
    check("and links once confirmed", (await linkBill(o.ref, left.number!, true)).ok, true);

    const o2 = await makeOrder([item("7302", "A", "AD77", 1)]);
    const b3 = await plain();
    const s = await fillIn(o2.ref, c.id);
    const both = await Promise.all([linkBill(o2.ref, b3.number!), saveBill(s)]);
    check("linking one bill while another is made: one goes through, the other asks", [both.filter((x) => x.ok).length, Boolean(both[0].confirm || both[1].websiteWarning)], [1, true]);
  }
  {
    const second = await makeUser("owner2");
    await prisma.user.updateMany({ where: { id: { in: owners.map((o) => o.id) } }, data: { active: false } });
    const r = await Promise.all([as(owner, () => toggleUserActive(fd({ userId: second.id }))), as(second, () => toggleUserActive(fd({ userId: owner.id })))]);
    check("two owners switching each other off: one is stopped", r.filter((x) => x.ok).length, 1);
    check("an owner is left", await prisma.user.count({ where: { role: "OWNER", active: true } }), 1);
    await prisma.user.updateMany({ where: { id: { in: [...owners.map((o) => o.id), owner.id, second.id] } }, data: { active: true } });
    signIn(owner);
    const off = await toggleUserActive(fd({ userId: second.id }));
    const on = await toggleUserActive(fd({ userId: second.id }));
    check("one owner can still switch another off and on", [off.ok, on.ok], [true, true]);
    check("nobody can switch off their own login", (await toggleUserActive(fd({ userId: owner.id }))).ok, false);
  }

  console.log("What the website sends later");
  {
    const o = await makeOrder([item("7401", "A", "AE77", 1)]);
    const read = () => prisma.websiteOrder.findUniqueOrThrow({ where: { ref: o.ref }, select: { discountPaisa: true, paidPaisa: true, tracking: true } });
    await saveOrders([{ ...o, discountPaisa: 10_000, paidPaisa: 90_000, tracking: "T1" }]);
    check("the same order with more detail is updated", await read(), { discountPaisa: 10_000, paidPaisa: 90_000, tracking: "T1" });
    await saveOrders([{ ...o, updatedAt: new Date(Date.parse(o.updatedAt) - 1000).toISOString() }]);
    check("an older copy still changes nothing", await read(), { discountPaisa: 10_000, paidPaisa: 90_000, tracking: "T1" });
  }

  console.log("Sign-in and the activity log");
  {
    const said = async (name: string, over: object) => {
      const u = await makeUser(name, { role: "STAFF", passwordHash: await bcrypt.hash(TAG, 4), ...over });
      await checkPassword(u.username, TAG);
      return (await prisma.auditLog.findFirstOrThrow({ where: { entityId: u.id } })).summary.replace(u.username, "X");
    };
    check("a switched-off login is not logged as signed in", await said("off", { active: false }), "X tried to sign in, but the login is switched off");
    check("a working one is", await said("on", {}), "X signed in");
    check("an ended demo login reads as before", await said("ended", { expiresAt: new Date(0) }), "X tried to sign in after the login ended");
  }

  console.log("The dashboard, with the real permission checks");
  {
    const page = async (u: User) => {
      signIn(u);
      const html = renderToStaticMarkup(createElement("div", null, await DashboardPage()));
      signIn(owner);
      return [html.includes("Today at the counter"), /Sales today/.test(html), /Sales this month/.test(html)];
    };
    const staff = (name: string, permissions: string[]) => makeUser(name, { role: "STAFF", permissions });
    check("the owner sees sales", await page(owner), [true, true, true]);
    check("staff with only Products don't", await page(await staff("packer", ["products"])), [true, false, false]);
    check("staff with Billing do", await page(await staff("counter", ["billing"])), [true, true, true]);
    check("staff with Reports do", await page(await staff("accountant", ["reports"])), [true, true, true]);
  }

  console.log("Downloads");
  {
    const o = await makeOrder([item("7501", "A", "AF77", 1)], { customerName: `=${TAG}()` });
    await addCustomerFromOrder(o.ref);
    const c = await prisma.customer.findFirstOrThrow({ where: { phone: o.customerPhone } });
    await createInvoice({ customerId: c.id, items: [{ description: `${TAG} y`, qty: 1, rateRs: 1000 }] });
    for (const type of ["aging", "customers", "invoices"]) {
      const text = await csv(type);
      check(`${type}: a name can't run as a formula`, [text.includes(`'=${TAG}()`), new RegExp(`(^|[,"\\n])=${TAG}`).test(text)], [true, false]);
    }
    await prisma.customer.update({ where: { id: c.id }, data: { openingBalancePaisa: -500_000 } });
    check("an amount below zero stays a number", (await csv("customers")).split("\r\n").find((l) => l.includes(`=${TAG}`))?.includes(",-5000.00,"), true);
  }
  {
    const hidden = await makeProduct({ name: `${TAG} hidden` }, 4);
    await prisma.product.update({ where: { id: hidden.id }, data: { active: false } });
    const empty = await makeProduct({ name: `${TAG} gone`, active: false }, 0);
    // Counted first, given a color later: the 10 have no color.
    const color = await prisma.color.create({ data: { name: `${TAG} blue`, hex: "#0000ff" } });
    colorIds.push(color.id);
    const colored = await makeProduct({ name: `${TAG} colored` }, 10);
    await prisma.productColor.create({ data: { productId: colored.id, colorId: color.id } });
    const lines = (await csv("stock-valuation")).split("\r\n");
    const of = (codeText: string) => lines.filter((l) => l.includes(`${codeText},`)).map((l) => l.split(",").at(-1));
    check("a hidden product that holds stock is listed", of(hidden.code), ["2000.00"]);
    check("and marked", lines.some((l) => l.includes(`${TAG} hidden (hidden)`)), true);
    check("a hidden one with none is not", of(empty.code), []);
    check("stock with no color has its own row", of(colored.code), ["0.00", "5000.00"]);
    const total = lines.find((l) => l.includes("TOTAL STOCK VALUE"))!.split(",").at(-1);
    const sheet = (await getBalanceSheet()).assets.find((a) => a.label === "Stock at average cost")!.amountPaisa;
    check("the total is the balance sheet's", total, (sheet / 100).toFixed(2));
    const staff = await makeUser("nobody", { role: "STAFF", permissions: ["products"] });
    const refused = await as(staff, () => download(new Request("http://localhost/"), { params: Promise.resolve({ type: "stock-valuation" }) }));
    signIn(owner);
    check("staff without Reports can't download it", refused.status, 403);
  }
} catch (e) {
  failures++;
  console.error(e);
} finally {
  await prisma.user.updateMany({ where: { id: { in: owners.map((o) => o.id) } }, data: { active: true } });
  const customers = await prisma.customer.findMany({ where: { OR: [{ name: { contains: TAG } }] }, select: { id: true } });
  const products = (await prisma.product.findMany({ where: { code: { startsWith: TAG } }, select: { id: true } })).map((p) => p.id);
  const users = (await prisma.user.findMany({ where: { username: { startsWith: TAG.toLowerCase() } }, select: { id: true } })).map((u) => u.id);
  const bills = (await prisma.invoice.findMany({ where: { customerId: { in: customers.map((c) => c.id) } }, select: { id: true } })).map((b) => b.id);
  const cheques = (await prisma.invoicePayment.findMany({ where: { invoiceId: { in: bills }, chequeId: { not: null } }, select: { chequeId: true } })).map((p) => p.chequeId!);
  await prisma.stockMovement.deleteMany({ where: { productId: { in: products } } });
  await prisma.invoicePayment.deleteMany({ where: { invoiceId: { in: bills } } });
  await prisma.cheque.deleteMany({ where: { id: { in: cheques } } });
  await prisma.invoiceItem.deleteMany({ where: { invoiceId: { in: bills } } });
  await prisma.invoice.deleteMany({ where: { id: { in: bills } } });
  await prisma.customerProductPrice.deleteMany({ where: { customerId: { in: customers.map((c) => c.id) } } });
  await prisma.websiteOrder.deleteMany({ where: { ref: { in: refs } } });
  await prisma.websiteProduct.deleteMany({ where: { code: { startsWith: TAG } } });
  await prisma.productColor.deleteMany({ where: { productId: { in: products } } });
  await prisma.product.deleteMany({ where: { id: { in: products } } });
  await prisma.color.deleteMany({ where: { id: { in: colorIds } } });
  await prisma.customer.deleteMany({ where: { id: { in: customers.map((c) => c.id) } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: users } }, { entityId: { in: users } }] } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  await prisma.$disconnect();
}

console.log(failures ? `\n${failures} FAILED` : "\nAll access and online order checks pass");
process.exit(failures ? 1 : 0);
