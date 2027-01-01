/**
 * The safety rules: two people can't take the same last stock, wrong passwords
 * pause a login, a password change ends old sign-ins, and every hand-made change
 * to a cash or bank balance says who made it.
 *
 *   npm run verify:safety
 *
 * Runs the real server actions, really at the same time, so unlike the other
 * verify scripts it cannot sit inside one rolled-back transaction. It writes its
 * own records and removes them at the end. LOCAL DATABASE ONLY.
 */
import "dotenv/config";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:safety only runs against a local database. Set TEST_DATABASE_URL to one.");
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.DIRECT_URL = url;
process.env.AUTH_SECRET ??= randomBytes(24).toString("hex");

const { prisma } = await import("../src/lib/prisma.js");
const { runWithMcpActor } = await import("../src/lib/mcp/context.js");
const { createInvoice, editInvoice, voidInvoice } = await import("../src/app/(app)/billing/actions.js");
const { createPurchase, voidPurchase } = await import("../src/app/(app)/purchases/actions.js");
const { createTransfer } = await import("../src/lib/transfers.js");
const { recordDrawing, recordTransfer, adjustAccount } = await import("../src/app/(app)/cash-bank/actions.js");
const { checkPassword, passwordStamp, MAX_WRONG_TRIES, PAUSE_MINUTES } = await import("../src/lib/login-guard.js");
const { getCurrentStock } = await import("../src/lib/stock.js");

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` — got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
const heading = (t: string) => console.log(`\n${t}`);

// Outside a web request Next's page refresh throws, after the save has finished.
// It is reported through console.error; everything here is judged by what is in
// the database, so that one message is dropped and any other is still shown.
const realError = console.error;
console.error = (...a: unknown[]) => {
  if (!a.some((x) => String(x).includes("static generation store missing"))) realError(...a);
};

const TAG = `ZZSAFE${randomBytes(3).toString("hex")}`;
const PASSWORD = randomBytes(9).toString("base64url");
const productIds: string[] = [];
let userId = "";
let settingsBefore: { booksClosedThrough: Date | null } | null = null;

try {
  const user = await prisma.user.create({
    data: { name: TAG, username: TAG.toLowerCase(), passwordHash: await bcrypt.hash(PASSWORD, 10), role: "OWNER", mcpEnabled: true },
  });
  userId = user.id;
  const actor = { id: user.id, name: user.name, username: user.username, role: user.role } as unknown as Parameters<typeof runWithMcpActor>[0];
  const as = <T,>(fn: () => Promise<T>) => runWithMcpActor(actor, fn) as Promise<T>;
  const customer = await prisma.customer.create({ data: { name: TAG } });
  const supplier = await prisma.supplier.create({ data: { name: TAG } });
  const other = await prisma.location.create({ data: { name: `${TAG} store` } });
  const product = async (name: string, qtyMilli: number) => {
    const p = await prisma.product.create({ data: { code: `${TAG}-${name}`, name: `${TAG} ${name}`, latestCostPaisa: 100 } });
    productIds.push(p.id);
    if (qtyMilli) await prisma.stockMovement.create({ data: { productId: p.id, type: "ADJUST", qtyMilli, unitCostPaisa: 100, reason: "Opening stock count" } });
    return p;
  };
  const bill = (items: { productId: string; qty: number }[]) => ({
    customerId: customer.id,
    items: items.map((i) => ({ ...i, rateRs: 10 })),
    payments: [],
    confirmBelowCost: true,
    confirmOverLimit: true,
  });
  const billsWith = (productId: string) => prisma.invoice.count({ where: { status: "ACTIVE", items: { some: { productId } } } });

  heading("Two people selling the last stock at the same moment");
  for (let round = 1; round <= 4; round++) {
    const p = await product(`race${round}`, 5000);
    const res = await Promise.all([1, 2, 3].map(() => as(() => createInvoice(bill([{ productId: p.id, qty: 5 }])))));
    check(`round ${round}: 3 at once, one bill, stock 0, the others told it is short`,
      [await billsWith(p.id), await getCurrentStock(p.id), res.filter((r) => "shortStock" in r && r.shortStock).length], [1, 0, 2]);
  }

  heading("Different kinds of save meeting on the same stock");
  {
    const p = await product("transfer", 5000);
    await Promise.all([
      as(() => createInvoice(bill([{ productId: p.id, qty: 5 }]))),
      createTransfer({ fromLocationId: "loc_shop", toLocationId: other.id, items: [{ productId: p.id, qty: 5 }] }, user.username),
    ]);
    const shop = await prisma.stockMovement.aggregate({ where: { productId: p.id, locationId: "loc_shop" }, _sum: { qtyMilli: true } });
    check("a bill and a transfer: the shop ends at 0, not below", shop._sum.qtyMilli, 0);
  }
  {
    const p = await product("purchase", 0);
    await as(() => createPurchase({ supplierId: supplier.id, paidBy: "CREDIT", items: [{ productId: p.id, qty: 5, unitCostRs: 1 }] }));
    const pur = await prisma.purchase.findFirstOrThrow({ where: { items: { some: { productId: p.id } } } });
    const fd = new FormData();
    fd.set("purchaseId", pur.id);
    fd.set("reason", TAG);
    await Promise.all([as(() => createInvoice(bill([{ productId: p.id, qty: 5 }]))), as(() => voidPurchase(fd)), as(() => voidPurchase(fd))]);
    check("a bill and two voids of the purchase it came from: stock ends at 0", await getCurrentStock(p.id), 0);
  }
  {
    const p = await product("edit", 5000);
    await as(() => createInvoice(bill([{ productId: p.id, qty: 1 }])));
    const inv = await prisma.invoice.findFirstOrThrow({ where: { items: { some: { productId: p.id } } } });
    await Promise.all([
      as(() => editInvoice({ ...bill([{ productId: p.id, qty: 5 }]), invoiceId: inv.id })),
      as(() => createInvoice(bill([{ productId: p.id, qty: 4 }]))),
    ]);
    check("raising a bill to 5 while someone sells the other 4: stock ends at 0", await getCurrentStock(p.id), 0);
  }
  {
    const p = await product("void", 5000);
    await as(() => createInvoice(bill([{ productId: p.id, qty: 5 }])));
    const inv = await prisma.invoice.findFirstOrThrow({ where: { items: { some: { productId: p.id } } } });
    const fd = new FormData();
    fd.set("invoiceId", inv.id);
    fd.set("reason", TAG);
    await Promise.all([1, 2, 3].map(() => as(() => voidInvoice(fd))));
    check("three voids of one bill put its stock back once", await getCurrentStock(p.id), 5000);
  }
  {
    const [a, b] = [await product("a", 20000), await product("b", 20000)];
    await Promise.all(
      [0, 1, 2, 3, 4, 5].map((i) =>
        as(() => createInvoice(bill((i % 2 ? [a, b] : [b, a]).map((p) => ({ productId: p.id, qty: 1 })))))
      )
    );
    check("six bills sharing two products in opposite order all save", [await billsWith(a.id), await getCurrentStock(b.id)], [6, 14000]);
  }

  heading("Wrong passwords");
  const name = user.username;
  const failed = () => prisma.auditLog.count({ where: { entityId: user.id, action: "LOGIN_FAILED" } });
  check("the right password works", (await checkPassword(name, PASSWORD))?.id, user.id);
  check("spaces and capitals in the username don't matter", (await checkPassword(` ${name.toUpperCase()} `, PASSWORD))?.id, user.id);
  check("a username that does not exist is refused", await checkPassword(`${name}x`, PASSWORD), null);
  for (let i = 1; i < MAX_WRONG_TRIES; i++) await checkPassword(name, "wrong");
  check(`${MAX_WRONG_TRIES - 1} wrong tries: the right password still works`, (await checkPassword(name, PASSWORD))?.id, user.id);
  for (let i = 1; i <= MAX_WRONG_TRIES; i++) await checkPassword(name, "wrong");
  check(`${MAX_WRONG_TRIES} wrong tries: even the right password is refused`, await checkPassword(name, PASSWORD), null);
  const before = await failed();
  for (let i = 0; i < 3; i++) await checkPassword(name, "wrong");
  check("tries while paused are not counted, so the pause can't be stretched", await failed(), before);
  await prisma.auditLog.updateMany({
    where: { entityId: user.id, action: { in: ["LOGIN", "LOGIN_FAILED"] } },
    data: { createdAt: new Date(Date.now() - (PAUSE_MINUTES + 1) * 60_000) },
  });
  check("after the pause the right password works again", (await checkPassword(name, PASSWORD))?.id, user.id);
  await prisma.auditLog.deleteMany({ where: { entityId: user.id } });
  await Promise.all(Array.from({ length: 30 }, () => checkPassword(name, "wrong")));
  check(`30 guesses at the same moment: at most ${MAX_WRONG_TRIES} are checked`, (await failed()) <= MAX_WRONG_TRIES, true);

  heading("Password change");
  const newHash = await bcrypt.hash("another-password", 10);
  check("the stamp changes with the password", passwordStamp(user.passwordHash) === passwordStamp(newHash), false);
  check("the stamp is not the stored hash", user.passwordHash.includes(passwordStamp(user.passwordHash)), false);

  heading("Cash and bank changes say who made them");
  const [from, to] = await Promise.all(["one", "two"].map((n) => prisma.moneyAccount.create({ data: { name: `${TAG} ${n}`, kind: "BANK" } })));
  const form = (o: Record<string, string>) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(o)) fd.set(k, v);
    return fd;
  };
  const all = async () => {
    await as(() => adjustAccount(form({ accountId: from.id, amountRs: "-250", note: "count" })));
    await as(() => recordTransfer(form({ fromAccountId: from.id, toAccountId: to.id, amountRs: "100" })));
    await as(() => recordDrawing(form({ accountId: to.id, amountRs: "40" })));
  };
  await all();
  const logs = await prisma.auditLog.findMany({ where: { userId: user.id, entity: "MoneyAccount" }, orderBy: { createdAt: "asc" }, select: { action: true, username: true } });
  check("adjustment, transfer and withdrawal are each logged once, by name", logs.map((l) => `${l.action} ${l.username}`),
    ["CASH_ADJUST", "CASH_TRANSFER", "CASH_DRAWING"].map((a) => `${a} ${user.username}`));
  const moves = () => prisma.moneyMovement.count({ where: { accountId: { in: [from.id, to.id] } } });
  check("and each moved the money (4 rows)", await moves(), 4);
  settingsBefore = await prisma.businessSettings.findUniqueOrThrow({ where: { id: "default" }, select: { booksClosedThrough: true } });
  await prisma.businessSettings.update({ where: { id: "default" }, data: { booksClosedThrough: new Date(Date.now() + 86_400_000) } });
  await all();
  check("with today closed, none of the three is saved", await moves(), 4);
} finally {
  if (settingsBefore) await prisma.businessSettings.update({ where: { id: "default" }, data: settingsBefore });
  const inv = (await prisma.invoice.findMany({ where: { customer: { name: TAG } }, select: { id: true } })).map((x) => x.id);
  const pur = (await prisma.purchase.findMany({ where: { supplier: { name: TAG } }, select: { id: true } })).map((x) => x.id);
  await prisma.stockMovement.deleteMany({ where: { productId: { in: productIds } } });
  await prisma.stockTransfer.deleteMany({ where: { toLocation: { name: `${TAG} store` } } });
  await prisma.invoiceItem.deleteMany({ where: { invoiceId: { in: inv } } });
  await prisma.invoice.deleteMany({ where: { id: { in: inv } } });
  await prisma.supplierLedgerEntry.deleteMany({ where: { supplier: { name: TAG } } });
  await prisma.purchaseItem.deleteMany({ where: { purchaseId: { in: pur } } });
  await prisma.purchase.deleteMany({ where: { id: { in: pur } } });
  await prisma.customerProductPrice.deleteMany({ where: { productId: { in: productIds } } });
  await prisma.product.deleteMany({ where: { id: { in: productIds } } });
  await prisma.customer.deleteMany({ where: { name: TAG } });
  await prisma.supplier.deleteMany({ where: { name: TAG } });
  await prisma.location.deleteMany({ where: { name: `${TAG} store` } });
  await prisma.moneyMovement.deleteMany({ where: { account: { name: { startsWith: TAG } } } });
  await prisma.moneyAccount.deleteMany({ where: { name: { startsWith: TAG } } });
  if (userId) {
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId }, { entityId: userId }] } });
    await prisma.user.delete({ where: { id: userId } });
  }
  const left = (await prisma.product.count({ where: { code: { startsWith: TAG } } })) + (await prisma.user.count({ where: { name: TAG } }));
  check("no test records left behind", left, 0);
  await prisma.$disconnect();
}

console.log(failures ? `\n${failures} check(s) FAILED.` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
