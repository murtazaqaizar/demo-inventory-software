/**
 * The dashboard's sales figures agree with the income statement and the sales
 * report: returns come off, and a bill dated ahead waits for its day. The
 * activity log lists every entry once, however many share a moment.
 *
 *   npm run verify:reports-fixes
 *
 * Runs the real save actions. Writes its own records and removes them at the end.
 * LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:reports-fixes only runs against a local database. Set TEST_DATABASE_URL to one.");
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

const { renderToStaticMarkup } = await import("react-dom/server");
const { prisma } = await import("../src/lib/prisma.js");
const { createInvoice } = await import("../src/app/(app)/billing/actions.js");
const { createReturn } = await import("../src/app/(app)/returns/actions.js");
const { getIncomeStatement, getSalesTotals } = await import("../src/lib/reports.js");
const { getSalesReport } = await import("../src/lib/sales-report.js");
const { registerReportTools } = await import("../src/lib/mcp/tools/reports.js");
const { default: ActivityPage } = await import("../src/app/(app)/activity/page.js");
const { dateInputValue } = await import("../src/lib/dates.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}

const tag = `zz-reports-${Date.now()}`;
const user = await prisma.user.create({ data: { name: tag, username: tag, passwordHash: "x", role: "OWNER" } });
signedIn.user = { id: user.id, name: user.name, username: user.username, role: "OWNER" };
const customer = await prisma.customer.create({ data: { name: tag } });

const now = new Date();
const [y, m, d] = [now.getFullYear(), now.getMonth(), now.getDate()];
const endOf = (day: Date) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), 23, 59, 59, 999);
const today = { from: new Date(y, m, d), to: endOf(new Date(y, m, d)) };
const month = { from: new Date(y, m, 1), to: endOf(new Date(y, m + 1, 0)) };
const last = { from: new Date(y, m - 1, 1), to: endOf(new Date(y, m, 0)) };
const dashboard = async () => {
  const s = await getSalesTotals({ startToday: today.from, startMonth: month.from, startLastMonth: last.from, endLastMonth: last.to });
  return [s.today, s.month, s.lastMonth];
};
const statement = async () => {
  const out: number[] = [];
  for (const p of [today, month, last]) out.push((await getIncomeStatement(p.from, p.to)).statement.salesPaisa);
  return out;
};
const report = async () => {
  const out: number[] = [];
  for (const p of [today, month, last]) out.push((await getSalesReport({ ...p, view: "bill" })).totals.netPaisa);
  return out;
};
const agree = async (what: string) => {
  const s = await statement();
  check(`${what}: the dashboard matches the income statement`, await dashboard(), s);
  check(`${what}: and the sales report`, await report(), s);
};
const bill = async (qty: number, date?: string) => {
  const r = await createInvoice({
    customerId: customer.id, date, isOld: date !== undefined && date < dateInputValue(now),
    items: [{ description: `${tag} item`, qty, rateRs: 1000, costRs: 1 }], payments: [],
  });
  if (!r.ok || !("invoiceId" in r)) throw new Error(JSON.stringify(r));
  return r.invoiceId as string;
};

try {
  console.log("Sales on the dashboard");
  const start = await dashboard();
  const id = await bill(5);
  check("a bill of Rs 5,000 today adds to today and the month", (await dashboard()).map((v, i) => v - start[i]), [500_000, 500_000, 0]);
  const back = await createReturn({
    customerId: customer.id, invoiceId: id, refundMethod: "CREDIT_TO_ACCOUNT",
    items: [{ description: `${tag} item`, qty: 2, rateRs: 1000, costRs: 1 }], confirmMoreThanSold: true,
  });
  check("the return saves", back.ok, true);
  check("Rs 2,000 returned comes off", (await dashboard()).map((v, i) => v - start[i]), [300_000, 300_000, 0]);
  await agree("after a return");

  console.log("A bill dated ahead");
  const before = await dashboard();
  await bill(1, dateInputValue(new Date(y, m + 1, 10)));
  check("next month's bill saves but is not counted yet", await dashboard(), before);
  await bill(1, dateInputValue(new Date(y, m, d + 1)));
  const tomorrowIsThisMonth = new Date(y, m, d + 1).getMonth() === m;
  check("tomorrow's bill is not in today", (await dashboard()).map((v, i) => v - before[i]), [0, tomorrowIsThisMonth ? 100_000 : 0, 0]);
  await agree("with bills dated ahead");

  console.log("The edges of a day and a month, Pakistan time");
  const edge = await bill(7);
  for (const [what, date, add] of [
    ["the last moment of today is today", today.to, [700_000, 700_000, 0]],
    ["the first moment of tomorrow is not", new Date(today.to.getTime() + 1), [0, tomorrowIsThisMonth ? 700_000 : 0, 0]],
    ["the last moment of the month is this month", month.to, [d === month.to.getDate() ? 700_000 : 0, 700_000, 0]],
    ["the first moment of next month is not", new Date(month.to.getTime() + 1), [0, 0, 0]],
    ["the last moment of last month is last month", last.to, [0, 0, 700_000]],
  ] as [string, Date, number[]][]) {
    await prisma.invoice.update({ where: { id: edge }, data: { status: "VOIDED" } });
    const without = await dashboard();
    await prisma.invoice.update({ where: { id: edge }, data: { status: "ACTIVE", date } });
    check(what, (await dashboard()).map((v, i) => v - without[i]), add);
  }
  if (back.ok && "creditNoteId" in back) {
    const without = await dashboard();
    await prisma.creditNote.update({ where: { id: back.creditNoteId as string }, data: { date: last.to } });
    check("a return counts on its own date, not its bill's", (await dashboard()).map((v, i) => v - without[i]), [200_000, 200_000, -200_000]);
  }
  await agree("with returns in another month");

  console.log("The AI's dashboard summary");
  const tools: Record<string, (a: object) => Promise<{ content: { text: string }[] }>> = {};
  const server = { registerTool: (name: string, _config: unknown, run: (typeof tools)[string]) => { tools[name] = run; } };
  registerReportTools(server as never, { userId: user.id, role: "OWNER", access: { role: "OWNER", permissions: [] } } as never, "");
  const ai = JSON.parse((await tools.get_dashboard_summary({})).content[0].text).sales;
  check("gives the same three figures", [ai.today.paisa, ai.thisMonth.paisa, ai.lastMonth.paisa], await statement());

  console.log("Activity log pages");
  const at = new Date();
  await prisma.auditLog.createMany({
    data: Array.from({ length: 900 }, (_, i) => ({ username: `${tag}-log`, action: "TEST", entity: "Test", summary: `${tag}#${i}#`, createdAt: at })),
  });
  const seen: string[] = [];
  for (let page = 1; page <= 60; page++) {
    const html = renderToStaticMarkup(await ActivityPage({ searchParams: Promise.resolve({ q: `${tag}-log`, page: String(page) }) } as never));
    const found = [...html.matchAll(new RegExp(`${tag}#(\\d+)#`, "g"))].map((x) => x[1]);
    if (found.length === 0 || seen.length >= 900) break;
    seen.push(...found);
  }
  check("900 entries of one moment: each listed once", [seen.length, new Set(seen).size], [900, 900]);
} catch (e) {
  failures++;
  console.error("  FAIL  stopped:", e);
} finally {
  await prisma.creditNote.deleteMany({ where: { customerId: customer.id } });
  await prisma.invoice.deleteMany({ where: { customerId: customer.id } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ userId: user.id }, { username: `${tag}-log` }] } });
  await prisma.customer.delete({ where: { id: customer.id } });
  await prisma.user.delete({ where: { id: user.id } });
  await prisma.$disconnect();
}
console.log(failures ? `${failures} check(s) FAILED.` : "All checks passed.");
process.exit(failures ? 1 : 0);
