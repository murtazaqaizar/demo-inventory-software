/**
 * The site runs on Pakistan time although Vercel's servers run in UTC: a bill made
 * at 1:30 AM shows at 1:30 AM, on that day, in that day's filters and that month's
 * report, and a day picked on a form stays that day.
 *
 *   npm run verify:timezone
 *
 * Renders the real pages. Writes its own records and removes them at the end.
 * LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:timezone only runs against a local database. Set TEST_DATABASE_URL to one.");
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.DIRECT_URL = url;
process.env.AUTH_SECRET ??= randomBytes(24).toString("hex");

// Start as Vercel does, then run the app's own start-up hook.
process.env.TZ = "UTC";
process.env.NEXT_RUNTIME = "nodejs";
await (await import("../src/instrumentation.js")).register();

(globalThis as Record<string, unknown>).__safetySignedIn = { user: { id: "tz", name: "tz", username: "tz", role: "OWNER" } };
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "@/lib/guards"
      ? { url: new URL("./safety-guards-stub.cjs", import.meta.url).href, format: "commonjs", shortCircuit: true }
      : next(specifier, context),
});

const { renderToStaticMarkup } = await import("react-dom/server");
const { prisma } = await import("../src/lib/prisma.js");
const { default: ActivityPage } = await import("../src/app/(app)/activity/page.js");
const { default: PurchaseOrdersPage } = await import("../src/app/(app)/purchase-orders/page.js");
const { default: TransfersPage } = await import("../src/app/(app)/transfers/page.js");
const { GET } = await import("../src/app/api/export/[type]/route.js");
const { dateFromInput, dateInputValue, dayEnd, dayStart } = await import("../src/lib/dates.js");
const { resolvePeriod } = await import("../src/lib/reports.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}

const TAG = `tz${randomBytes(4).toString("hex")}`;
const early = new Date("2026-11-30T20:30:00Z"); // 1 Dec 2026, 1:30 AM in Pakistan
const afternoon = new Date("2026-12-01T10:15:00Z"); // 1 Dec 2026, 3:15 PM
const before = new Date("2026-11-30T18:30:00Z"); // 30 Nov 2026, 11:30 PM

try {
  console.log("\nDays and months");
  check("1:30 AM is on the day it was made", dateInputValue(early), "2026-12-01");
  const picked = dateFromInput("2026-12-01")!;
  check("a day picked on a form stays that day", dateInputValue(picked), "2026-12-01");
  check("  and falls in that day's filter", picked >= dayStart("2026-12-01") && picked <= dayEnd("2026-12-01"), true);
  const dec = resolvePeriod({ month: "2026-12" });
  check("December starts at midnight in Pakistan", dec.from.toISOString(), "2026-11-30T19:00:00.000Z");
  check("  and ends at midnight", dec.to.toISOString(), "2026-12-31T18:59:59.999Z");

  console.log("\nActivity log");
  await prisma.auditLog.createMany({
    data: [early, afternoon, before].map((createdAt, i) => ({
      username: TAG, action: "TZ_TEST", entity: "Test", summary: `${TAG}-${["early", "afternoon", "before"][i]}`, createdAt,
    })),
  });
  const page = async (range: { from?: string; to?: string }) => {
    const html = renderToStaticMarkup(await ActivityPage({ searchParams: Promise.resolve({ q: TAG, ...range }) }));
    return [...html.matchAll(/data-label="When">([^<]*)<[\s\S]*?data-label="Detail">[^<]*-(\w+)</g)].map((m) => `${m[2]} ${m[1]}`);
  };
  const all = await page({});
  check("3 entries listed", all.length, 3);
  check("3:15 PM shows as 3:15 PM", /0?3:15\s*pm/i.test(all.find((r) => r.startsWith("afternoon")) ?? ""), true);
  check("1:30 AM shows as 1:30 AM on 1 Dec", /^early 0?1.Dec.*0?1:30\s*am/i.test(all.find((r) => r.startsWith("early")) ?? ""), true);
  const names = (rows: string[]) => rows.map((r) => r.split(" ")[0]);
  check("the 1 Dec filter has both 1 Dec entries only", names(await page({ from: "2026-12-01", to: "2026-12-01" })), ["afternoon", "early"]);
  check("the 30 Nov filter has the 11:30 PM entry only", names(await page({ from: "2026-11-30", to: "2026-11-30" })), ["before"]);

  console.log("\nPurchase order and transfer filters");
  const shop = await prisma.location.findFirstOrThrow();
  const place = await prisma.location.create({ data: { name: TAG } });
  const po = await prisma.purchaseOrder.create({ data: { vendorName: TAG, date: early } });
  const move = await prisma.stockTransfer.create({ data: { fromLocationId: shop.id, toLocationId: place.id, username: TAG, createdAt: early } });
  for (const [name, Page, id] of [["purchase order", PurchaseOrdersPage, po.id], ["transfer", TransfersPage, move.id]] as const) {
    const on = async (d: string) => renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ from: d, to: d }) })).includes(id);
    check(`a ${name} made at 1:30 AM is listed on its own day only`, [await on("2026-12-01"), await on("2026-11-30")], [true, false]);
  }

  console.log("\nSpreadsheet download");
  await prisma.expense.create({ data: { category: TAG, amountPaisa: 100, date: early } });
  const csv = await (await GET(new Request("http://localhost/api/export/expenses"), { params: Promise.resolve({ type: "expenses" }) })).text();
  check("the expense made at 1:30 AM has that day's date", csv.split(/\r?\n/).find((l) => l.includes(TAG))?.replace(/"/g, "").slice(0, 10), "2026-12-01");
} finally {
  await prisma.expense.deleteMany({ where: { category: TAG } });
  await prisma.auditLog.deleteMany({ where: { username: TAG } });
  await prisma.purchaseOrder.deleteMany({ where: { vendorName: TAG } });
  await prisma.stockTransfer.deleteMany({ where: { username: TAG } });
  await prisma.location.deleteMany({ where: { name: TAG } });
  await prisma.$disconnect();
}
console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
