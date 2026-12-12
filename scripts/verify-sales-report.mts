/**
 * READ-ONLY check for the sales by brand / by party report (src/lib/sales-report.ts).
 *
 *   npm run verify:sales-report
 *
 * Works the figures out a second, plain way — every bill and return line pulled
 * into JS and added up — and compares, for several periods, both views, and the
 * brand / party filters. Also checks the report's totals equal the income
 * statement's sales and COGS. Performs no writes. Exits non-zero on a difference.
 */
import "dotenv/config";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const isLocal = ["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname);
process.env.DATABASE_URL = url;

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: url, ...(isLocal ? {} : { ssl: { rejectUnauthorized: false } }) }),
});

const { getSalesReport, NO_BRAND, CUSTOM_ITEMS } = await import("../src/lib/sales-report.js");
const { getIncomeStatement } = await import("../src/lib/reports.js");

let failures = 0;
let checks = 0;
const eq = (label: string, a: unknown, b: unknown) => {
  checks++;
  const ja = JSON.stringify(a);
  const jb = JSON.stringify(b);
  if (ja !== jb) {
    failures++;
    console.error(`MISMATCH ${label}\n  expected=${ja}\n  report  =${jb}`);
  }
};

const amt = (qtyMilli: number, ratePaisa: number) => Math.round((qtyMilli * ratePaisa) / 1000);

// Each bill line's amount less its share of the bill's discount, worked out
// here a second, plain way: lines in id order (byte order), each share rounded
// on the running total so a bill's shares add up to its discountPaisa exactly.
// Integer maths, so no floating-point rounding at the .5 edges.
const roundDiv = (a: bigint, b: bigint) => (2n * a + b) / (2n * b); // a, b ≥ 0
function netShares(
  discountPaisa: number,
  lines: { id: string; amount: number }[],
): Map<string, number> {
  const sorted = [...lines].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const sub = BigInt(sorted.reduce((s, l) => s + l.amount, 0));
  const d = BigInt(discountPaisa);
  const out = new Map<string, number>();
  let cum = 0n;
  for (const l of sorted) {
    const prev = cum;
    cum += BigInt(l.amount);
    const share = sub > 0n ? Number(roundDiv(d * cum, sub) - roundDiv(d * prev, sub)) : 0;
    out.set(l.id, l.amount - share);
  }
  return out;
}

const productSel = { select: { brandId: true, category: { select: { unit: { select: { short: true } } } } } } as const;

type Line = {
  customerId: string;
  brand: string;
  unit: string;
  invoiceId: string | null; // null for return lines
  doc: string; // bill-view row: the bill, or "cn:"+id for a return with no bill
  qty: number;
  amount: number;
  cogs: number;
  sign: 1 | -1;
};

async function plainLines(from: Date, to: Date): Promise<Line[]> {
  const [bills, returns] = await Promise.all([
    prisma.invoice.findMany({
      where: { status: "ACTIVE", date: { gte: from, lte: to } },
      select: { id: true, customerId: true, discountPaisa: true, items: { select: { id: true, productId: true, qtyMilli: true, ratePaisa: true, unitCostPaisa: true, isSample: true, product: productSel } } },
    }),
    prisma.creditNote.findMany({
      where: { date: { gte: from, lte: to } },
      select: { id: true, invoiceId: true, customerId: true, items: { select: { productId: true, qtyMilli: true, ratePaisa: true, unitCostPaisa: true, product: productSel } } },
    }),
  ]);
  const brandOf = (it: { productId: string | null; product: { brandId: string | null } | null }) =>
    it.productId === null ? CUSTOM_ITEMS : (it.product?.brandId ?? NO_BRAND);
  const unitOf = (it: { product: { category: { unit: { short: string } } | null } | null }) => it.product?.category?.unit.short ?? "pcs";
  const out: Line[] = [];
  for (const b of bills) {
    const net = netShares(
      b.discountPaisa,
      b.items.map((it) => ({ id: it.id, amount: it.isSample ? 0 : amt(it.qtyMilli, it.ratePaisa) })),
    );
    for (const it of b.items)
      if (!it.isSample)
        out.push({ customerId: b.customerId, brand: brandOf(it), unit: unitOf(it), invoiceId: b.id, doc: b.id, qty: it.qtyMilli, amount: net.get(it.id)!, cogs: amt(it.qtyMilli, it.unitCostPaisa), sign: 1 });
  }
  for (const n of returns)
    for (const it of n.items)
      out.push({ customerId: n.customerId, brand: brandOf(it), unit: unitOf(it), invoiceId: null, doc: n.invoiceId ?? `cn:${n.id}`, qty: it.qtyMilli, amount: amt(it.qtyMilli, it.ratePaisa), cogs: amt(it.qtyMilli, it.unitCostPaisa), sign: -1 });
  return out;
}

function expected(lines: Line[], view: "brand" | "party" | "bill" | "all") {
  const rows = new Map<string, { bills: Set<string>; sales: number; returns: number; cogs: number; qty: Map<string, number> }>();
  for (const l of lines) {
    const key = view === "brand" ? l.brand : view === "party" ? l.customerId : view === "bill" ? l.doc : "all";
    const r = rows.get(key) ?? { bills: new Set<string>(), sales: 0, returns: 0, cogs: 0, qty: new Map<string, number>() };
    rows.set(key, r);
    if (l.invoiceId) r.bills.add(l.invoiceId);
    if (l.sign === 1) r.sales += l.amount;
    else r.returns += l.amount;
    r.cogs += l.sign * l.cogs;
    if (l.brand !== CUSTOM_ITEMS) r.qty.set(l.unit, (r.qty.get(l.unit) ?? 0) + l.sign * l.qty);
  }
  const shape = (r: { bills: Set<string>; sales: number; returns: number; cogs: number; qty: Map<string, number> }) => ({
    bills: r.bills.size,
    sales: r.sales,
    returns: r.returns,
    net: r.sales - r.returns,
    cogs: r.cogs,
    profit: r.sales - r.returns - r.cogs,
    qty: [...r.qty].filter(([, q]) => q !== 0).sort(([a], [b]) => a.localeCompare(b)),
  });
  return new Map([...rows].map(([k, r]) => [k, shape(r)]));
}

const fromReport = (r: { bills: number; salesPaisa: number; returnsPaisa: number; netPaisa: number; cogsPaisa: number; profitPaisa: number; qty: { qtyMilli: number; unit: string }[] }) => ({
  bills: r.bills,
  sales: r.salesPaisa,
  returns: r.returnsPaisa,
  net: r.netPaisa,
  cogs: r.cogsPaisa,
  profit: r.profitPaisa,
  qty: r.qty.map((q) => [q.unit, q.qtyMilli] as [string, number]).sort(([a], [b]) => a.localeCompare(b)),
});

const now = new Date();
const periods = [
  { label: "this month", from: new Date(now.getFullYear(), now.getMonth(), 1), to: now },
  { label: "last 90 days", from: new Date(now.getTime() - 90 * 86_400_000), to: now },
  { label: "all time", from: new Date(2000, 0, 1), to: now },
];

for (const p of periods) {
  const lines = await plainLines(p.from, p.to);
  const brands = [...new Set(lines.map((l) => l.brand))];
  const parties = [...new Set(lines.map((l) => l.customerId))];

  for (const view of ["brand", "party", "bill"] as const) {
    const report = await getSalesReport({ from: p.from, to: p.to, view });
    const exp = expected(lines, view);
    eq(`${p.label} ${view}: row keys`, [...exp.keys()].sort(), report.rows.map((r) => r.key).sort());
    for (const r of report.rows) eq(`${p.label} ${view} ${r.name}`, exp.get(r.key), fromReport(r));
    const all = expected(lines, "all").get("all");
    if (all) eq(`${p.label} ${view}: totals`, all, fromReport(report.totals));

    // Filters: one brand on the party view, one party on the brand view.
    for (const b of brands.slice(0, 4)) {
      const f = await getSalesReport({ from: p.from, to: p.to, view: "party", brand: b });
      const e = expected(lines.filter((l) => l.brand === b), "party");
      for (const r of f.rows) eq(`${p.label} party view, brand ${b}: ${r.name}`, e.get(r.key), fromReport(r));
      eq(`${p.label} party view, brand ${b}: rows`, e.size, f.rows.length);
    }
    for (const c of parties.slice(0, 4)) {
      const f = await getSalesReport({ from: p.from, to: p.to, view: "brand", customerId: c });
      const e = expected(lines.filter((l) => l.customerId === c), "brand");
      for (const r of f.rows) eq(`${p.label} brand view, party ${c}: ${r.name}`, e.get(r.key), fromReport(r));
      eq(`${p.label} brand view, party ${c}: rows`, e.size, f.rows.length);
    }

    // Bill view: one brand, one party, and both (the client's "this brand,
    // bill by bill, which party" question).
    if (view === "bill") {
      for (const b of brands.slice(0, 4)) {
        const f = await getSalesReport({ from: p.from, to: p.to, view: "bill", brand: b });
        const e = expected(lines.filter((l) => l.brand === b), "bill");
        for (const r of f.rows) eq(`${p.label} bill view, brand ${b}: ${r.name}`, e.get(r.key), fromReport(r));
        eq(`${p.label} bill view, brand ${b}: rows`, e.size, f.rows.length);
        const brandTotal = (await getSalesReport({ from: p.from, to: p.to, view: "brand" })).rows.find((r) => r.key === b);
        eq(`${p.label} bill view, brand ${b}: total = brand row`, brandTotal && fromReport(brandTotal), fromReport(f.totals));
        const c = lines.find((l) => l.brand === b)?.customerId;
        if (c) {
          const g = await getSalesReport({ from: p.from, to: p.to, view: "bill", brand: b, customerId: c });
          const e2 = expected(lines.filter((l) => l.brand === b && l.customerId === c), "bill");
          for (const r of g.rows) {
            eq(`${p.label} bill view, brand ${b}, party ${c}: ${r.name}`, e2.get(r.key), fromReport(r));
            eq(`${p.label} bill view, brand ${b}, party ${c}: ${r.name} party`, c, r.partyId);
          }
          eq(`${p.label} bill view, brand ${b}, party ${c}: rows`, e2.size, g.rows.length);
        }
      }
    }

    // Must agree with the income statement on /reports.
    const { statement } = await getIncomeStatement(p.from, p.to);
    eq(`${p.label} ${view}: net sales = income statement sales`, statement.salesPaisa, report.totals.netPaisa);
    eq(`${p.label} ${view}: cost = income statement COGS`, statement.cogsPaisa, report.totals.cogsPaisa);
  }
  console.log(`${p.label}: ${lines.length} lines, ${brands.length} brand keys, ${parties.length} parties`);
}

await prisma.$disconnect();
if (failures) {
  console.error(`${failures} of ${checks} checks FAILED`);
  process.exit(1);
}
console.log(`verify:sales-report — all ${checks} checks pass`);
