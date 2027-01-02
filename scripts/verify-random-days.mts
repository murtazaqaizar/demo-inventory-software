/**
 * Random days in the shop: the books agree after every step, whatever the order.
 *
 *   npm run verify:random-days          SEED=7 STEPS=300 npm run verify:random-days
 *
 * Bills, edits, re-issues, voids, returns, cheques, payments, purchases and hidden
 * customers in a random order, through the real save actions. After each step the
 * balance sheet, statements, Who owes me, supplier balances and stock ledger must
 * agree, and a step that was refused must have changed nothing. Odd seeds make no
 * returns and end by undoing everything: what is left must be what there was.
 * A failure names its seed, and the same seed does the same steps again. PEOPLE=3
 * makes three people save at the same moment (then the order is not repeatable).
 *
 * Writes its own records and removes them at the end. LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:random-days only runs against a local database. Set TEST_DATABASE_URL to one.");
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.DIRECT_URL = url;
process.env.AUTH_SECRET ??= randomBytes(24).toString("hex");
process.env.TZ = "Asia/Karachi"; // the shop's days, as src/instrumentation.ts sets them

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
const { createReturn } = await import("../src/app/(app)/returns/actions.js");
const { deleteProduct, recordMovement } = await import("../src/app/(app)/products/actions.js");
const { deleteCustomer, recordCustomerPayment, removeBillFromPayment, restoreCustomer, reverseCustomerPayment } = await import("../src/app/(app)/customers/actions.js");
const { recordSupplierPayment } = await import("../src/app/(app)/suppliers/actions.js");
const { createPurchase, updatePurchase, voidPurchase } = await import("../src/app/(app)/purchases/actions.js");
const { saveTransfer } = await import("../src/app/(app)/transfers/actions.js");
const receivables = await import("../src/lib/receivables.js");
const { docTotal, getAging, getCustomerBalances, paymentCounts, sumPaid } = receivables;
const { getCreditPurchases, getSupplierBalance, getSupplierBalances } = await import("../src/lib/suppliers.js");
const { buildStatement } = await import("../src/lib/statement.js");
const { buildLedgers } = await import("../src/lib/product-ledger.js");
const { getStockMap } = await import("../src/lib/stock.js");
const { getBalanceSheet } = await import("../src/lib/balance-sheet.js");
const { GET: download } = await import("../src/app/api/export/[type]/route.js");
const { dateInputValue } = await import("../src/lib/dates.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
const fd = (o: Record<string, string | number>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, String(v));
  return f;
};
type Saved = { ok: boolean; error?: string; invoiceId?: string; purchaseId?: string };
const must = (r: unknown): Saved => {
  if (!(r as Saved).ok) throw new Error(`refused: ${JSON.stringify(r)}`);
  return r as Saved;
};

// Everything here now stays; everything newer goes at the end.
// Children before the rows they point at.
const TABLES = [
  "moneyMovement", "stockMovement", "creditNote", "payment", "supplierLedgerEntry", "invoice", "purchase",
  "cheque", "stockTransfer", "expense", "quotation", "product", "customer", "supplier", "location", "auditLog", "user",
] as const;
type Table = { findMany(a: object): Promise<{ id: string }[]>; deleteMany(a: object): Promise<unknown> };
const table = (t: string) => (prisma as unknown as Record<string, Table>)[t];
const had = new Map<string, Set<string>>();
for (const t of TABLES) had.set(t, new Set((await table(t).findMany({ select: { id: true } })).map((r) => r.id)));

const tag = `zz-days-${Date.now()}`;
const user = await prisma.user.create({ data: { name: tag, username: tag, passwordHash: "x", role: "OWNER" } });
signedIn.user = { id: user.id, name: user.name, username: user.username, role: "OWNER" };
const cash = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "CASH" }, orderBy: { createdAt: "asc" } });
const bank = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "BANK" }, orderBy: { createdAt: "asc" } });
const walkIn =
  (await prisma.customer.findFirst({ where: { isCashCustomer: true } })) ??
  (await prisma.customer.create({ data: { name: `${tag} cash`, isCashCustomer: true } }));
const shop = await prisma.location.findFirstOrThrow({ orderBy: { createdAt: "asc" } });
const colors = await prisma.color.findMany({ take: 2, orderBy: { name: "asc" } });

let n = 0;
const customers: string[] = [walkIn.id];
const suppliers: string[] = [];
const products: string[] = [];
const newCustomer = async (openingBalancePaisa = 0) => {
  const c = await prisma.customer.create({ data: { name: `${tag} c${++n}`, openingBalancePaisa } });
  customers.push(c.id);
  return c.id;
};
const newSupplier = async () => {
  const s = await prisma.supplier.create({ data: { name: `${tag} s${++n}` } });
  suppliers.push(s.id);
  return s.id;
};
const newProduct = async (costRs: number, withColors = false) => {
  const p = await prisma.product.create({
    data: {
      code: `${tag}-${++n}`, name: `${tag} p${n}`, latestCostPaisa: costRs * 100,
      ...(withColors ? { colors: { create: colors.map((c) => ({ colorId: c.id })) } } : {}),
    },
  });
  products.push(p.id);
  for (const c of withColors ? colors : [null])
    must(await recordMovement(fd({ productId: p.id, kind: "ADJUST", qty: 100, ...(c ? { colorId: c.id } : {}) })));
  return p.id;
};

const stockOnSheet = (b: Awaited<ReturnType<typeof getBalanceSheet>>) =>
  b.assets.filter((a) => a.label.startsWith("Stock")).reduce((s, a) => s + a.amountPaisa, 0);

// Every disagreement in the books now, in words.
async function disagreements(): Promise<string[]> {
  const out: string[] = [];
  const [sheet, balances, aging, supplierBalances, stock, ledgers, payments, bills, entries, purchases] = await Promise.all([
    getBalanceSheet(),
    getCustomerBalances(),
    getAging(),
    getSupplierBalances(),
    getStockMap(products),
    buildLedgers(products, {}),
    prisma.payment.findMany({ where: { customerId: { in: customers } }, include: { allocations: { include: { invoice: { select: { number: true, customerId: true } } } } } }),
    prisma.invoice.findMany({
      where: { customerId: { in: customers }, status: "ACTIVE" },
      include: {
        items: true,
        payments: { include: { cheque: { select: { status: true } } } },
        allocations: { include: { payment: { include: { cheque: { select: { status: true } } } } } },
      },
    }),
    prisma.supplierLedgerEntry.findMany({ where: { supplierId: { in: suppliers } }, include: { allocations: { include: { purchase: { select: { number: true, supplierId: true } } } } } }),
    prisma.purchase.findMany({ where: { supplierId: { in: suppliers } }, include: { ledgerEntries: true, supplierPaid: true } }),
  ]);

  if (sheet.unexplainedPaisa !== 0) out.push(`balance sheet can't explain ${sheet.unexplainedPaisa / 100}`);

  const owed = new Map(aging.map((a) => [a.customerId, a.total]));
  // Walk-in bills still owing stand apart on Who owes me.
  const walkInOwes = await receivables.getWalkInOutstanding?.();
  if (walkInOwes) owed.set(walkInOwes.customerId, walkInOwes.totalPaisa);
  for (const id of customers) {
    const s = await buildStatement(id, {});
    const bal = balances.get(id) ?? 0;
    const who = s!.customer.isCashCustomer ? "walk-in" : s!.customer.name.replace(tag, "").trim();
    if (s!.closing !== bal || s!.totals.outstanding !== bal) out.push(`${who}: balance ${bal / 100}, statement ${s!.closing / 100}`);
    if ((owed.get(id) ?? 0) !== Math.max(0, bal)) out.push(`${who}: balance ${bal / 100}, Who owes me ${(owed.get(id) ?? 0) / 100}`);
  }

  for (const id of suppliers) {
    const bal = await getSupplierBalance(id);
    const own = entries.filter((e) => e.supplierId === id).reduce((s, e) => s + (e.direction === "PAYMENT" ? -e.amountPaisa : e.amountPaisa), 0);
    const owing = (await getCreditPurchases(id)).reduce((s, p) => s + p.owingPaisa, 0);
    if (own !== bal || (supplierBalances.get(id) ?? 0) !== bal) out.push(`supplier: balance ${bal / 100}, entries ${own / 100}`);
    if (owing !== Math.max(0, bal)) out.push(`supplier: balance ${bal / 100}, purchases owing ${owing / 100}`);
  }

  for (const l of ledgers) {
    const held = stock.get(l.product.id) ?? 0;
    if (l.closing !== held) out.push(`${l.product.code}: stock ${held / 1000}, ledger ${l.closing / 1000}`);
  }
  const csv = await (await download(new Request("http://localhost/api/export/stock-valuation"), { params: Promise.resolve({ type: "stock-valuation" }) })).text();
  const total = Math.round(Number(csv.match(/TOTAL STOCK VALUE,(-?[\d.]+)/)?.[1]) * 100);
  if (total !== stockOnSheet(sheet)) out.push(`stock download ${total / 100}, balance sheet ${stockOnSheet(sheet) / 100}`);

  for (const p of payments) {
    const used = p.allocations.reduce((s, a) => s + a.amountPaisa, 0);
    if (used > p.amountPaisa) out.push(`a payment of ${p.amountPaisa / 100} covers bills for ${used / 100}`);
    for (const a of p.allocations) if (!p.reversedAt && a.invoice.customerId !== p.customerId) out.push(`bill #${a.invoice.number} holds another customer's payment`);
  }
  for (const b of bills) {
    const paid = sumPaid(b.payments) + b.allocations.filter((a) => paymentCounts(a.payment)).reduce((s, a) => s + a.amountPaisa, 0);
    if (paid > docTotal(b)) out.push(`bill #${b.number} of ${docTotal(b) / 100} has ${paid / 100} against it`);
  }
  for (const e of entries) {
    // (A voided cash purchase puts a minus payment here: it covers nothing.)
    const used = e.allocations.reduce((s, a) => s + a.amountPaisa, 0);
    if (used > Math.max(0, e.amountPaisa)) out.push(`a supplier payment of ${e.amountPaisa / 100} covers purchases for ${used / 100}`);
    for (const a of e.allocations) if (a.purchase.supplierId !== e.supplierId) out.push(`purchase #${a.purchase.number} holds another supplier's payment`);
  }
  // (A voided one keeps its links: the money counts as an advance again.)
  for (const p of purchases.filter((x) => x.status === "ACTIVE")) {
    const charge = p.ledgerEntries.filter((e) => e.direction === "CHARGE").reduce((s, e) => s + e.amountPaisa, 0);
    const paid = p.supplierPaid.reduce((s, a) => s + a.amountPaisa, 0);
    if (paid > Math.max(0, charge)) out.push(`purchase #${p.number} of ${charge / 100} has ${paid / 100} against it`);
  }
  return out;
}

// The same numbers for the same seed, so a failure can be run again.
const seed = Number(process.env.SEED ?? 1);
const STEPS = Number(process.env.STEPS ?? 120);
const PEOPLE = Number(process.env.PEOPLE ?? 1); // how many save at the same moment
let state = seed * 2654435761;
const random = () => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (a: number, z: number) => a + Math.floor(random() * (z - a + 1));
const one = <T,>(a: T[]): T => a[int(0, a.length - 1)];
const chance = (p: number) => random() < p;
const rs = (most: number) => (chance(0.7) ? int(1, most) : int(1, most * 100) / 100);

const yes = { confirmBelowCost: true, confirmOverLimit: true, confirmShortStock: true, shortStockReason: "test", confirmOldMoney: true, confirmPaid: true };
const today = dateInputValue(new Date());
const daysAgo = (d: number) => dateInputValue(new Date(Date.now() - d * 86_400_000));

// Everything that must be as it was after a save that was refused, or once all is undone.
async function picture() {
  const [money, stock, balances, payables] = await Promise.all([
    prisma.moneyMovement.groupBy({ by: ["accountId"], _sum: { amountPaisa: true } }),
    prisma.stockMovement.groupBy({ by: ["productId", "colorId", "locationId"], where: { productId: { in: products } }, _sum: { qtyMilli: true } }),
    getCustomerBalances(),
    getSupplierBalances(),
  ]);
  const rows: [string, number][] = [
    ...money.map((m): [string, number] => [`money ${m.accountId}`, m._sum.amountPaisa ?? 0]),
    ...stock.map((m): [string, number] => [`stock ${m.productId} ${m.colorId} ${m.locationId}`, m._sum.qtyMilli ?? 0]),
    ...customers.map((id): [string, number] => [`customer ${id}`, balances.get(id) ?? 0]),
    ...suppliers.map((id): [string, number] => [`supplier ${id}`, payables.get(id) ?? 0]),
  ];
  return new Map(rows.filter(([, v]) => v !== 0));
}
const changed = (a: Map<string, number>, b: Map<string, number>) =>
  [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k)).map((k) => `${k}: ${a.get(k) ?? 0} became ${b.get(k) ?? 0}`);

const plain = [] as string[];
let colored = "";
const party = () => one(customers);
const goods = (most: number, rate: number) =>
  Array.from({ length: int(1, 3) }, () => {
    const productId = chance(0.25) ? colored : one(plain);
    return { productId, ...(productId === colored ? { colorId: one(colors).id } : {}), qty: int(1, most), rateRs: rs(rate), unitCostRs: rs(rate), isSample: chance(0.1) };
  });
const billItems = () => [
  ...goods(6, 900),
  ...(chance(0.2) ? [{ description: `${tag} outside`, qty: int(1, 3), rateRs: rs(300), costRs: rs(200), ...(chance(0.6) ? { costPaidFromId: one([cash.id, bank.id]) } : {}) }] : []),
];
let cheques = 0;
const payments = (total: number, mustPay: boolean) => {
  if (!mustPay && chance(0.4)) return [];
  const all = Math.round(total * 100) / 100;
  const some = mustPay || chance(0.4) ? all : Math.round(all * random() * 100) / 100;
  if (some <= 0) return [];
  const kind = one(["CASH", "ONLINE", "CHEQUE"]);
  return [{ method: kind, amountRs: some, ...(kind === "CHEQUE" ? { chequeNumber: `${tag}-${++cheques}`, chequeBank: "HBL", chequeDate: today } : {}) }];
};
const sum = (items: { qty: number; rateRs: number; isSample?: boolean }[]) => items.reduce((s, i) => s + (i.isSample ? 0 : Math.round(i.qty * i.rateRs * 100)), 0) / 100;
const billForm = (customerId = party()) => {
  const items = billItems();
  const total = sum(items as { qty: number; rateRs: number }[]);
  const discountRs = chance(0.3) ? Math.floor(total * random() * 0.3) : 0;
  return { customerId, items, discountRs, payments: payments(total - discountRs, customerId === walkIn.id), ...yes, ...(chance(0.2) ? { locationId: one([shop.id, godown]) } : {}) };
};
let godown = "";
const buyForm = () => {
  const paidBy = one(["CREDIT", "CREDIT", "CASH", "BANK"]);
  return { supplierId: one(suppliers), paidBy, freightRs: chance(0.3) ? int(1, 500) : 0, items: goods(20, 600).map(({ productId, qty, unitCostRs, ...c }) => ({ productId, qty, unitCostRs, colorId: (c as { colorId?: string }).colorId })), ...yes };
};
const liveBills = () => prisma.invoice.findMany({ where: { customerId: { in: customers }, status: "ACTIVE", createdById: user.id }, include: { items: true }, orderBy: { number: "asc" } });
const livePurchases = () => prisma.purchase.findMany({ where: { supplierId: { in: suppliers }, status: "ACTIVE" }, orderBy: { number: "asc" } });
const livePayments = () => prisma.payment.findMany({ where: { customerId: { in: customers }, reversedAt: null }, include: { allocations: true }, orderBy: { id: "asc" } });
const waiting = () => prisma.cheque.findMany({ where: { number: { startsWith: tag }, status: "PENDING" }, orderBy: { number: "asc" } });

const nothing = { ok: false, error: "nothing to do it to" };
const withReturns = seed % 2 === 0;
const ACTS: Record<string, () => Promise<unknown>> = {
  bill: () => createInvoice(billForm()),
  "dated bill": () => createInvoice({ ...billForm(), date: daysAgo(int(1, 50)) }),
  "old bill": () => createInvoice({ ...billForm(), date: daysAgo(int(60, 90)), isOld: true, oldBillNo: `${tag}-${++cheques}`, recordOnly: chance(0.3) }),
  "edit bill": async () => {
    const b = await liveBills();
    if (!b.length) return nothing;
    const was = one(b);
    return editInvoice({ ...billForm(chance(0.7) ? was.customerId : party()), invoiceId: was.id });
  },
  "re-issue bill": async () => {
    const b = await liveBills();
    if (!b.length) return nothing;
    const was = one(b);
    return createInvoice({ ...billForm(was.customerId), replacesInvoiceId: was.id });
  },
  "void bill": async () => {
    const b = await liveBills();
    return b.length ? voidInvoice(fd({ invoiceId: one(b).id, reason: "test" })) : nothing;
  },
  return: async () => {
    const b = (await liveBills()).filter((x) => x.items.some((i) => i.productId));
    if (!withReturns || !b.length) return nothing;
    const from = one(b);
    const i = one(from.items.filter((x) => x.productId));
    return createReturn({
      customerId: from.customerId, ...(chance(0.8) ? { invoiceId: from.id } : {}), refundMethod: one(["CASH_REFUND", "CREDIT_TO_ACCOUNT"]), confirmMoreThanSold: true,
      items: [{ productId: i.productId, colorId: i.colorId ?? undefined, qty: int(1, i.qtyMilli / 1000), rateRs: i.isSample ? 0 : i.ratePaisa / 100 }],
    });
  },
  pay: async () => {
    const customerId = one(customers.filter((c) => c !== walkIn.id));
    const b = (await liveBills()).filter((x) => x.customerId === customerId);
    const amountRs = rs(5000);
    const method = one(["CASH", "ONLINE", "CHEQUE"]);
    return recordCustomerPayment(fd({
      customerId, amountRs, method, confirmOverpay: "1", ...(method === "CHEQUE" ? { chequeNumber: `${tag}-${++cheques}`, chequeBank: "HBL", chequeDate: today } : {}),
      ...(b.length && chance(0.5) ? { [`bill_${one(b).id}`]: Math.min(amountRs, rs(3000)) } : {}),
    }));
  },
  "reverse payment": async () => {
    const p = await livePayments();
    return p.length ? reverseCustomerPayment(fd({ paymentId: one(p).id, reason: "test" })) : nothing;
  },
  "take a bill off a payment": async () => {
    const a = (await livePayments()).flatMap((p) => p.allocations).sort((x, y) => (x.id < y.id ? -1 : 1));
    return a.length ? removeBillFromPayment({ allocationId: one(a).id, mode: one(["REDUCE", "ADVANCE"]) }) : nothing;
  },
  cheque: async () => {
    const c = await waiting();
    return c.length ? setChequeStatus(fd({ chequeId: one(c).id, status: one(["CLEARED", "BOUNCED"]), destination: one(["BANK", "CASH"]) })) : nothing;
  },
  buy: () => createPurchase(buyForm()),
  "edit purchase": async () => {
    const p = await livePurchases();
    return p.length ? updatePurchase({ ...buyForm(), purchaseId: one(p).id }) : nothing;
  },
  "void purchase": async () => {
    const p = await livePurchases();
    return p.length ? voidPurchase(fd({ purchaseId: one(p).id, reason: "test" })) : nothing;
  },
  "pay supplier": async () => {
    const supplierId = one(suppliers);
    const p = (await livePurchases()).filter((x) => x.supplierId === supplierId && x.onCredit);
    const amountRs = rs(4000);
    return recordSupplierPayment(fd({ supplierId, amountRs, method: one(["CASH", "BANK"]), confirmOverpay: "1", ...(p.length && chance(0.6) ? { [`purchase_${one(p).id}`]: Math.min(amountRs, rs(2000)) } : {}) }));
  },
  "move stock": () => {
    const from = one([shop.id, godown]);
    return saveTransfer({ fromLocationId: from, toLocationId: from === godown ? shop.id : godown, items: [{ productId: one(plain), qty: int(1, 10) }] });
  },
  "hide or show customer": async () => {
    const id = one(customers.filter((c) => c !== walkIn.id));
    // One never used is deleted for good, which these days can't go on from.
    if (chance(0.5)) return restoreCustomer(fd({ customerId: id }));
    return (await prisma.invoice.count({ where: { customerId: id } })) ? deleteCustomer(fd({ customerId: id })) : nothing;
  },
  "hide product": () => deleteProduct(fd({ productId: one(plain) })),
};
const WEIGHTS: [string, number][] = [["bill", 16], ["dated bill", 4], ["old bill", 3], ["edit bill", 14], ["re-issue bill", 5], ["void bill", 5], ["return", 10], ["pay", 12], ["reverse payment", 4], ["take a bill off a payment", 4], ["cheque", 9], ["buy", 9], ["edit purchase", 9], ["void purchase", 3], ["pay supplier", 7], ["move stock", 3], ["hide or show customer", 3], ["hide product", 1]];
const names = WEIGHTS.flatMap(([k, w]) => Array<string>(w).fill(k));

try {
  godown = (await prisma.location.create({ data: { name: `${tag} godown` } })).id;
  for (const opening of [0, 0, 1234_56]) await newCustomer(opening);
  for (let i = 0; i < 2; i++) await newSupplier();
  for (const cost of [500, 77, 333]) plain.push(await newProduct(cost));
  colored = await newProduct(120, true);
  const start = await picture();
  const before = new Set(await disagreements());
  const done: Record<string, number> = {};
  const refusals = new Map<string, number>();
  const wrong: string[] = [];
  const until = Date.now() + Number(process.env.SECONDS ?? 40) * 1000;
  let steps = 0;

  let was = start;
  while (steps < STEPS && Date.now() < until && wrong.length === 0) {
    const name = Array.from({ length: PEOPLE }, () => one(names)).join(" + ");
    steps++;
    const results = await Promise.all(name.split(" + ").map(async (act): Promise<Saved & { act: string }> => {
      try {
        return { ...((await ACTS[act]()) as Saved), act };
      } catch (e) {
        return { ok: false, error: `THREW ${(e as Error).message}`, act };
      }
    }));
    const is = await picture();
    for (const r of results) {
      if (r.ok) {
        done[r.act] = (done[r.act] ?? 0) + 1;
        continue;
      }
      const why = `${r.act}: ${(r.error ?? JSON.stringify(r)).replace(/[\d,.#]+/g, "0").slice(0, 110)}`;
      refusals.set(why, (refusals.get(why) ?? 0) + 1);
      if (/THREW|unexpected|went wrong/i.test(r.error ?? "")) wrong.push(`step ${steps} ${r.act}: ${r.error}`);
    }
    const moved = results.some((r) => r.ok) ? [] : changed(was, is);
    if (moved.length) wrong.push(`step ${steps} ${name} was refused (${results[0].error}) but ${moved.join("; ")}`);
    wrong.push(...(await disagreements()).filter((d) => !before.has(d)).map((d) => `step ${steps} ${name}: ${d}`));
    was = is;
  }
  check(`seed ${seed}: ${steps} random steps, the books agree after each one`, wrong, []);
  if (process.env.SHOW) console.log(done, [...refusals].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} x ${k}`).join("\n"));

  if (!withReturns && wrong.length === 0) {
    // Undo it all, the newest first. What is left must be what there was.
    const stuck: string[] = [];
    const undo = async (what: string, run: () => Promise<unknown>) => {
      const r = (await run()) as Saved;
      if (!r.ok) stuck.push(`${what}: ${r.error}`);
    };
    for (const p of await livePayments()) await undo("payment", () => reverseCustomerPayment(fd({ paymentId: p.id, reason: "test" })));
    for (const b of await liveBills()) await undo("bill", () => voidInvoice(fd({ invoiceId: b.id, reason: "test" })));
    const sales = changed(start, await picture()).filter((c) => c.startsWith("customer"));
    for (const t of await prisma.stockTransfer.findMany({ where: { OR: [{ fromLocationId: godown }, { toLocationId: godown }] }, select: { id: true } }))
      await prisma.stockMovement.deleteMany({ where: { transferId: t.id } });
    for (const p of (await livePurchases()).reverse()) await undo("purchase", () => voidPurchase(fd({ purchaseId: p.id, reason: "test" })));
    const paid = (await prisma.supplierLedgerEntry.findMany({ where: { supplierId: { in: suppliers } } })).filter((e) => e.direction === "PAYMENT").reduce((s, e) => s + e.amountPaisa, 0);
    const left = changed(start, await picture());
    check("everything can be undone", stuck, []);
    check("then no customer owes anything new", sales, []);
    check("the stock is what it was", left.filter((c) => c.startsWith("stock")), []);
    // A payment to a supplier has no undo: it stays as an advance with them, and out of the accounts.
    const money = async () => [...(await picture())].filter(([k]) => k.startsWith("money")).reduce((s, [, v]) => s + v, 0);
    const startMoney = [...start].filter(([k]) => k.startsWith("money")).reduce((s, [, v]) => s + v, 0);
    check("the money is what it was, less what suppliers hold", (await money()) - startMoney, -paid);
  }
} catch (e) {
  failures++;
  console.error("  FAIL  stopped:", e);
} finally {
  for (const t of TABLES) {
    const added = (await table(t).findMany({ select: { id: true } })).map((r) => r.id).filter((id) => !had.get(t)!.has(id));
    for (let i = 0; i < added.length; i += 1000) await table(t).deleteMany({ where: { id: { in: added.slice(i, i + 1000) } } });
  }
  await prisma.$disconnect();
}
console.log(failures ? `${failures} check(s) FAILED.` : "All checks passed.");
process.exit(failures ? 1 : 0);
