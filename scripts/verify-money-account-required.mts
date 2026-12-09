/**
 * Money must always land in Cash in Hand or the Bank.
 *
 * Several saves used to skip the Cash & Bank movement quietly when the account
 * was missing: the payment or refund was saved, but the balance never moved.
 * This removes both accounts inside a transaction that is always rolled back,
 * then checks every money-moving path now refuses with a clear message instead.
 *
 * LOCAL DATABASE ONLY: it refuses to run against anything but localhost.
 *   DATABASE_URL=postgresql://…@localhost:…/… npx tsx scripts/verify-money-account-required.mts
 */
import "dotenv/config";
import { PrismaClient, type Prisma } from "../src/generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const host = new URL(url!).hostname;
if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
  console.error(`Refusing to run against ${host}: this test removes accounts (rolled back) and is for a local database only.`);
  process.exit(2);
}
process.env.DATABASE_URL = url;

const { recordCustomerPaymentTx } = await import("../src/lib/customer-payments.ts");
const { writeInvoicePayments, getMoneyAccountIds } = await import("../src/lib/billing-effects.ts");
const { requireMoneyAccountId, MissingMoneyAccountError } = await import("../src/lib/money-accounts.ts");
const { describeActionError } = await import("../src/lib/action-errors.ts");

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
type Tx = Prisma.TransactionClient;

let failures = 0;
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};

async function refused(label: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    check(label, false, "it saved without an account");
  } catch (e) {
    check(label, e instanceof MissingMoneyAccountError, e instanceof Error ? e.message : String(e));
  }
}

class Rollback extends Error {}
async function rolledBack(body: (tx: Tx) => Promise<void>) {
  try {
    await db.$transaction(async (tx) => {
      await body(tx);
      throw new Rollback();
    }, { timeout: 60_000 });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
}

const before = await db.moneyMovement.count();
const customer = await db.customer.findFirst({ where: { isCashCustomer: false } });
const invoice = await db.invoice.findFirst({ where: { status: "ACTIVE" } });
if (!customer || !invoice) throw new Error("Seed data needed: a credit customer and an active bill.");

console.log("With Cash and Bank removed (rolled back afterwards):");
await rolledBack(async (tx) => {
  await tx.expense.updateMany({ data: { paidFromId: null } });
  await tx.moneyMovement.deleteMany({});
  await tx.moneyAccount.deleteMany({});

  await refused("customer payment in cash is refused", () =>
    recordCustomerPaymentTx(tx, { customerId: customer.id, customerName: customer.name, amountPaisa: 100_00, method: "CASH" }));
  await refused("customer payment online is refused", () =>
    recordCustomerPaymentTx(tx, { customerId: customer.id, customerName: customer.name, amountPaisa: 100_00, method: "ONLINE" }));
  await refused("cash paid on a bill is refused", async () =>
    writeInvoicePayments(tx, { invoiceId: invoice.id, invoiceNumber: invoice.number, customerName: customer.name, note: "test" },
      [{ method: "CASH", amountPaisa: 100_00 }] as Parameters<typeof writeInvoicePayments>[2]));
  await refused("supplier, purchase, refund and cheque paths (shared helper) refuse CASH", () => requireMoneyAccountId(tx, "CASH"));
  await refused("...and refuse BANK", () => requireMoneyAccountId(tx, "BANK"));
  check("cheque-only bill payment still saves (no money moves until it clears)", await writeInvoicePayments(
    tx, { invoiceId: invoice.id, invoiceNumber: invoice.number, customerName: customer.name, note: "test" },
    [{ method: "CHEQUE", amountPaisa: 100_00, chequeNumber: "T-1", chequeBank: "Test" }] as Parameters<typeof writeInvoicePayments>[2],
  ).then(() => true, () => false));
});

const message = describeActionError(new MissingMoneyAccountError("BANK"));
check("the person sees why, not a generic error", message.startsWith("There is no Bank account"), message);

console.log("\nWith the accounts in place (rolled back afterwards):");
await rolledBack(async (tx) => {
  const ids = await getMoneyAccountIds(tx);
  const payment = await recordCustomerPaymentTx(tx, { customerId: customer.id, customerName: customer.name, amountPaisa: 123_45, method: "CASH" });
  const moved = await tx.moneyMovement.findFirst({ where: { type: "CUSTOMER_PAYMENT", amountPaisa: 123_45 }, orderBy: { date: "desc" } });
  check("a cash payment lands in Cash in Hand", Boolean(payment) && moved?.accountId === ids.get("CASH"));
});

check("nothing left behind", (await db.moneyMovement.count()) === before);
await db.$disconnect();
console.log(failures ? `\n${failures} check(s) FAILED.` : "\nAll checks passed: money can't be saved without a Cash or Bank account.");
process.exit(failures ? 1 : 0);
