/**
 * The page behind "Free samples" and "Stock corrections" on the income statement:
 * its totals match the report, and removing entries keeps stock and profit right.
 *
 *   npm run verify:stock-entries
 *
 * Writes its own records and removes them at the end. LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:stock-entries only runs against a local database. Set TEST_DATABASE_URL to one.");
  process.exit(1);
}
process.env.DATABASE_URL = url;

const { prisma } = await import("../src/lib/prisma.js");
const { getIncomeStatement } = await import("../src/lib/reports.js");
const { getStockEntryList, removeStockEntries } = await import("../src/lib/stock-entry-list.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}

const TAG = `ZZENT${randomBytes(3).toString("hex")}`;
// A month of its own, so other records can't mix in.
const at = (day: number, hour = 10) => new Date(Date.UTC(2019, 4, day, hour));
const from = new Date(Date.UTC(2019, 4, 1));
const to = new Date(Date.UTC(2019, 5, 1) - 1);
const statement = async () => (await getIncomeStatement(from, to)).statement;
const totals = async () => {
  const { entries, billSamples } = await getStockEntryList(from, to);
  const sum = (kind: string) => entries.filter((e) => e.kind === kind).reduce((s, e) => s + e.valuePaisa, 0);
  return { samples: billSamples.reduce((s, b) => s + b.costPaisa, 0) - sum("sample"), loss: -sum("adjust") || 0 };
};

const user = await prisma.user.create({ data: { name: TAG, username: TAG.toLowerCase(), passwordHash: "x", role: "OWNER" } });
const store = await prisma.location.create({ data: { name: `${TAG} store` } });
const customer = await prisma.customer.create({ data: { name: TAG } });
const product = await prisma.product.create({ data: { code: TAG, name: TAG, latestCostPaisa: 126_000 } });
const stock = async () =>
  (await prisma.stockMovement.aggregate({ where: { productId: product.id, locationId: store.id }, _sum: { qtyMilli: true } }))._sum.qtyMilli ?? 0;
const move = (type: "ADJUST" | "RETURN_IN" | "SAMPLE_OUT" | "SALE_OUT", qty: number, createdAt: Date, reason: string, invoiceId?: string) =>
  prisma.stockMovement.create({
    data: { productId: product.id, locationId: store.id, type, qtyMilli: qty * 1000, unitCostPaisa: 126_000, reason, createdAt, invoiceId },
  });

try {
  const opening = await move("ADJUST", 28, at(1), "Opening stock (import)");
  const back = await move("RETURN_IN", 48, at(5, 7), "Customer return");
  await prisma.auditLog.create({
    data: { userId: user.id, username: user.username, action: "STOCK_MOVEMENT", entity: "Product", entityId: product.id, summary: TAG, createdAt: new Date(at(5, 7).getTime() + 1000) },
  });
  const sample = await move("SAMPLE_OUT", -48, at(5, 8), "Free sample / bonus");
  const bill = await prisma.invoice.create({
    data: {
      customerId: customer.id,
      date: at(11),
      items: { create: [{ productId: product.id, locationId: store.id, qtyMilli: 1000, ratePaisa: 0, unitCostPaisa: 15_000, isSample: true }] },
    },
  });
  const onBill = await move("SAMPLE_OUT", -1, at(11), "Sample", bill.id);
  // What is left behind when a customer is deleted for good: a sale with no bill.
  const orphan = await move("SALE_OUT", -2, at(12), "Sale");

  const before = await statement();
  check("samples total matches the income statement", (await totals()).samples, before.samplesCostPaisa);
  check("corrections total matches the income statement", (await totals()).loss, before.stockLossPaisa);
  const list = (await getStockEntryList(from, to)).entries;
  check("opening stock is not listed; the rest is", list.map((e) => e.id).sort(), [back.id, sample.id, orphan.id].sort());
  check("shows who entered it, or that the log doesn't say", [back.id, sample.id].map((id) => list.find((e) => e.id === id)?.enteredBy), [user.username, null]);

  const refuse = async (label: string, ids: string[], text: string) => {
    const rows = await prisma.stockMovement.count({ where: { productId: product.id } });
    const answer = await removeStockEntries(ids, "test", user);
    check(`${label}: refused`, answer?.includes(text), true);
    check(`${label}: nothing removed`, await prisma.stockMovement.count({ where: { productId: product.id } }), rows);
  };
  await refuse("the return on its own", [back.id], "don't cancel each other out");
  await refuse("the sample on its own", [sample.id], "don't cancel each other out");
  check("only the pair that cancels out can be ticked", list.filter((e) => e.removable).map((e) => e.id).sort(), [back.id, sample.id].sort());
  await refuse("opening stock", [opening.id], "can't be removed here");
  await refuse("a sample on a bill", [onBill.id], "can't be removed here");
  await refuse("a deleted customer's sale", [orphan.id], "can't be removed here");
  await refuse("a good entry together with a bad one", [back.id, sample.id, opening.id], "can't be removed here");
  await refuse("an entry that is gone", ["no-such-entry"], "can't be removed here");

  // Two people press Remove together: one wins, the other is told.
  const stockBefore = await stock();
  const both = await Promise.all([1, 2].map(() => removeStockEntries([back.id, sample.id], "entered twice", user)));
  check("removed once when pressed twice at the same time", both.filter((r) => r === null).length, 1);
  check("stock is unchanged", await stock(), stockBefore);
  const after = await statement();
  check("net profit is unchanged", after.netPaisa, before.netPaisa);
  check("free samples: only the one on the bill is left", after.samplesCostPaisa, 15_000);
  check("the page still matches the report", await totals(), { samples: after.samplesCostPaisa, loss: after.stockLossPaisa });
  const logs = await prisma.auditLog.findMany({ where: { action: "STOCK_ENTRY_REMOVE", userId: user.id } });
  check("both are in the Activity log with the reason", logs.filter((l) => l.summary.includes("48 of") && l.summary.endsWith("entered twice")).length, 2);

  // Closed books: an entry dated in a closed period stays.
  const late = await move("ADJUST", 3, at(15), "Miscount");
  const settings = await prisma.businessSettings.findUnique({ where: { id: "default" }, select: { booksClosedThrough: true } });
  await prisma.businessSettings.upsert({ where: { id: "default" }, update: { booksClosedThrough: to }, create: { id: "default", booksClosedThrough: to } });
  try {
    await refuse("an entry in a closed period", [late.id], "The books are closed");
  } finally {
    if (settings) await prisma.businessSettings.update({ where: { id: "default" }, data: { booksClosedThrough: settings.booksClosedThrough } });
    else await prisma.businessSettings.delete({ where: { id: "default" } });
  }
  await prisma.stockMovement.delete({ where: { id: late.id } });

  const single = await move("ADJUST", 3, at(20), "Miscount");
  await refuse("an entry nothing cancels out", [single.id], "don't cancel each other out");
} finally {
  await prisma.stockMovement.deleteMany({ where: { productId: product.id } });
  await prisma.invoice.deleteMany({ where: { customerId: customer.id } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ userId: user.id }, { entityId: product.id }] } });
  await prisma.product.delete({ where: { id: product.id } });
  await prisma.customer.delete({ where: { id: customer.id } });
  await prisma.location.delete({ where: { id: store.id } });
  await prisma.user.delete({ where: { id: user.id } });
  await prisma.$disconnect();
}

console.log(failures ? `\n${failures} check(s) FAILED.` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
