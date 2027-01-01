/**
 * "Add stock" on the Products page: stock goes up, and cash, bank, supplier
 * dues and profit do not move. A minus takes back a wrong entry and nothing more.
 *
 *   npm run verify:add-stock
 *
 * Runs the real save action. Writes its own records and removes them at the end.
 * LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:add-stock only runs against a local database. Set TEST_DATABASE_URL to one.");
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.DIRECT_URL = url;
process.env.AUTH_SECRET ??= randomBytes(24).toString("hex");

// The action asks who is signed in and refreshes pages, which need a web request.
const signedIn: { user?: { id: string; username: string } } = {};
(globalThis as Record<string, unknown>).__addStockUser = signedIn;
const STUBS: Record<string, string> = {
  "@/lib/guards": `const who = async () => ({ ...globalThis.__addStockUser.user, access: { role: "OWNER", permissions: [] } });
    class ForbiddenError extends Error {}
    module.exports = { ForbiddenError, requireUserApi: who, requireOwnerApi: who, requirePermApi: who };`,
  "next/cache": "module.exports = { revalidatePath() {} };",
};
registerHooks({
  resolve: (specifier, context, next) =>
    STUBS[specifier] ? { url: `stub:${encodeURIComponent(specifier)}`, format: "commonjs", shortCircuit: true } : next(specifier, context),
  load: (u, context, next) =>
    u.startsWith("stub:") ? { format: "commonjs", source: STUBS[decodeURIComponent(u.slice(5))], shortCircuit: true } : next(u, context),
});

const { prisma } = await import("../src/lib/prisma.js");
const { recordMovement } = await import("../src/app/(app)/products/actions.js");
const { getIncomeStatement } = await import("../src/lib/reports.js");
const { getStockEntryList } = await import("../src/lib/stock-entry-list.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}

const TAG = `ZZADD${randomBytes(3).toString("hex")}`;
const user = await prisma.user.create({ data: { name: TAG, username: TAG.toLowerCase(), passwordHash: "x", role: "OWNER" } });
signedIn.user = { id: user.id, username: user.username };
const places = await Promise.all(["A", "B"].map((n) => prisma.location.create({ data: { name: `${TAG} ${n}` } })));
const product = await prisma.product.create({ data: { code: TAG, name: TAG, latestCostPaisa: 50_000 } });
// Already bought once, so a plain count would be a gain: this is the client's case.
await prisma.stockMovement.create({
  data: { productId: product.id, locationId: places[0].id, type: "RETURN_IN", qtyMilli: 10_000, unitCostPaisa: 50_000, reason: "x", createdAt: new Date(Date.now() - 400 * 86_400_000) },
});

const save = (kind: string, qty: string, place = 0) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ productId: product.id, kind, qty, locationId: places[place].id })) fd.set(k, v);
  return recordMovement(fd);
};
const now = () => new Date();
const state = async () => {
  const { statement } = await getIncomeStatement(new Date(now().getTime() - 86_400_000), new Date(now().getTime() + 86_400_000));
  const sum = async (locationId: string) =>
    (await prisma.stockMovement.aggregate({ where: { productId: product.id, locationId }, _sum: { qtyMilli: true } }))._sum.qtyMilli ?? 0;
  return {
    stock: [await sum(places[0].id), await sum(places[1].id)],
    profit: statement.netPaisa,
    gain: statement.stockLossPaisa,
    money: [(await prisma.moneyMovement.aggregate({ _sum: { amountPaisa: true }, _count: true })), await prisma.purchase.count(), await prisma.supplierLedgerEntry.count()],
  };
};

try {
  const start = await state();
  check("50 pcs is added", await save("ADD_STOCK", "50"), { ok: true });
  check("stock goes up by 50; profit, gain and money stay the same", await state(), { ...start, stock: [60_000, 0] });
  const listed = (await getStockEntryList(new Date(now().getTime() - 86_400_000), new Date(now().getTime() + 86_400_000))).entries;
  check("it is not among the stock corrections", listed.filter((e) => e.code === TAG).length, 0);
  check("the Activity log says who added it", await prisma.auditLog.count({ where: { userId: user.id, summary: { startsWith: "Stock added: +50" } } }), 1);

  check("a wrong entry can be taken back", await save("ADD_STOCK", "-20"), { ok: true });
  check("stock goes down; profit and money stay the same", await state(), { ...start, stock: [40_000, 0] });
  const tooMuch = await save("ADD_STOCK", "-31");
  check("but not more than was added", [tooMuch.ok, tooMuch.error?.includes("Only 30")], [false, true]);
  const elsewhere = await save("ADD_STOCK", "-1", 1);
  check("and not from another place", [elsewhere.ok, elsewhere.error?.includes("No stock was added here")], [false, true]);
  const both = await Promise.all([save("ADD_STOCK", "-30"), save("ADD_STOCK", "-30")]);
  check("two people taking it back at once: only one can", both.filter((r) => r.ok).length, 1);
  check("stock is back where it started", await state(), start);

  check("nothing chosen is refused", await save("", "5"), { ok: false, error: "Choose what you want to do first" });
  check("zero is refused", (await save("ADD_STOCK", "0")).ok, false);
  check("Adjust still changes profit, as before", [await save("ADJUST", "2"), (await state()).profit - start.profit], [{ ok: true }, 100_000]);
  check("Return in still works", [await save("RETURN_IN", "3"), (await state()).stock[0]], [{ ok: true }, 15_000]);
  check("Sample out still works", [await save("SAMPLE_OUT", "1"), (await state()).stock[0]], [{ ok: true }, 14_000]);
} finally {
  await prisma.stockMovement.deleteMany({ where: { productId: product.id } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ userId: user.id }, { entityId: product.id }] } });
  await prisma.product.delete({ where: { id: product.id } });
  await prisma.location.deleteMany({ where: { id: { in: places.map((p) => p.id) } } });
  await prisma.user.delete({ where: { id: user.id } });
  await prisma.$disconnect();
}
console.log(failures ? `\n${failures} check(s) FAILED.` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
