/**
 * Balance sheet (src/lib/balance-sheet.ts) and the profit rules it stands on:
 * hand-entered samples and stock losses count, opening stock does not, and a
 * return takes back the cost the goods were sold at.
 *
 *   npm run verify:balance-sheet
 *
 * Does one of everything the shop can do, through the shipped code, and after
 * each step checks two things: the sheet moved by exactly the expected amounts,
 * and the records still explain every paisa. Then it damages a record on purpose
 * and checks the sheet reports it. All inside one transaction that is always
 * rolled back. Point TEST_DATABASE_URL at a local copy, never at a live database.
 */
import "dotenv/config";
import { PrismaClient, type Prisma } from "../src/generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url!).hostname)) {
  console.error("verify:balance-sheet only runs against a local database. Set TEST_DATABASE_URL to one.");
  process.exit(1);
}
process.env.DATABASE_URL = url;

const base = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
type Tx = Prisma.TransactionClient;
let current: Tx | null = null;
(globalThis as unknown as { prisma: unknown }).prisma = new Proxy(base, {
  get: (target, prop) => {
    const src = (current ?? target) as unknown as Record<PropertyKey, unknown>;
    const v = src[prop];
    return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(src) : v;
  },
});

const { getBalanceSheet } = await import("../src/lib/balance-sheet.js");
const { getIncomeStatement } = await import("../src/lib/reports.js");
const { soldCosts, itemKey } = await import("../src/lib/returns.js");
const { writeSaleStock, writeInvoicePayments, voidInvoiceTx } = await import("../src/lib/billing-effects.js");
const { recordCustomerPaymentTx, reverseCustomerPaymentTx } = await import("../src/lib/customer-payments.js");
const { allocateLandedCost, applyAverageCost, applyPurchaseEffects, costLines, voidPurchaseEffects } = await import("../src/lib/purchasing.js");

const RS = 100;
let checks = 0;
let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  checks++;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
}
class Rollback extends Error {}

const profit = async () => (await getIncomeStatement(new Date(2000, 0, 1), new Date(2100, 0, 1))).statement;
const snap = async () => {
  const [sheet, p] = [await getBalanceSheet(), await profit()];
  const line = (label: string) => [...sheet.assets, ...sheet.liabilities, ...sheet.equity, ...sheet.oneSided].find((l) => l.label.startsWith(label))?.amountPaisa ?? 0;
  return { sheet, p, line };
};

try {
  await base.$transaction(
    async (tx) => {
      current = tx;
      const start = await snap();
      console.log(`\nStarting data: assets ${start.sheet.totalAssetsPaisa / 100}, equity ${start.sheet.totalEquityPaisa / 100}`);
      for (const l of start.sheet.oneSided) console.log(`  one-sided: ${l.label} ${l.amountPaisa / 100}`);
      check("starting data is fully explained", start.sheet.unexplainedPaisa, 0);

      // The step's effect on net profit, owner's equity, and any named lines, in rupees.
      async function step(label: string, run: () => Promise<unknown>, want: { profit: number; equity: number } & Record<string, number>) {
        const a = await snap();
        await run();
        const b = await snap();
        const got: Record<string, number> = { profit: (b.p.netPaisa - a.p.netPaisa) / RS, equity: (b.sheet.totalEquityPaisa - a.sheet.totalEquityPaisa) / RS };
        for (const k of Object.keys(want)) if (!(k in got)) got[k] = (b.line(k) - a.line(k)) / RS;
        const wanted = Object.fromEntries(Object.keys(got).map((k) => [k, want[k]]));
        check(label, got, wanted);
        check("  …still explained", b.sheet.unexplainedPaisa, 0);
      }

      for (const kind of ["CASH", "BANK"] as const) {
        if (!(await tx.moneyAccount.findFirst({ where: { kind } }))) await tx.moneyAccount.create({ data: { name: kind, kind } });
      }
      const cash = await tx.moneyAccount.findFirstOrThrow({ where: { kind: "CASH" }, orderBy: { createdAt: "asc" } });
      const bank = await tx.moneyAccount.findFirstOrThrow({ where: { kind: "BANK" }, orderBy: { createdAt: "asc" } });
      const product = await tx.product.create({ data: { code: "VBS-P", name: "verify-bs product", latestCostPaisa: 100 * RS } });
      const cost = async () => (await tx.product.findUniqueOrThrow({ where: { id: product.id } })).latestCostPaisa;
      const supplier = await tx.supplier.create({ data: { name: "verify-bs supplier" } });
      let customer = { id: "", name: "verify-bs customer" };
      const hand = async (type: "ADJUST" | "SAMPLE_OUT" | "RETURN_IN", qty: number, reason?: string) =>
        tx.stockMovement.create({ data: { productId: product.id, type, qtyMilli: qty * 1000, unitCostPaisa: await cost(), reason } });
      const move = (type: "ADJUST" | "DRAWING" | "EXPENSE" | "REFUND", rs: number) =>
        tx.moneyMovement.create({ data: { accountId: cash.id, type, amountPaisa: rs * RS } });

      type L = { qty: number; rate: number; cost?: number; sample?: boolean; custom?: string };
      async function bill(ls: L[], o: { pay?: { method: "CASH" | "ONLINE" | "CHEQUE"; rs: number }[]; discount?: number; old?: boolean; status?: "RECORD" } = {}) {
        const now = await cost();
        const lines = ls.map((l) => ({
          productId: l.custom ? null : product.id, colorId: null, description: l.custom ?? null, unit: "pcs", qtyMilli: l.qty * 1000,
          ratePaisa: l.rate * RS, unitCostPaisa: l.cost !== undefined ? l.cost * RS : now, isSample: l.sample ?? false,
        }));
        const inv = await tx.invoice.create({
          data: { customerId: customer.id, method: "UDHAAR", isOld: o.old, status: o.status, discountPaisa: (o.discount ?? 0) * RS, items: { create: lines } },
        });
        if (!o.old) await writeSaleStock(tx, inv.id, lines, "loc_shop");
        await writeInvoicePayments(tx, { invoiceId: inv.id, invoiceNumber: inv.number, customerName: customer.name, note: "bill" }, (o.pay ?? []).map((p) => ({ method: p.method, amountPaisa: p.rs * RS })));
        return inv;
      }
      async function purchase(qty: number, unit: number, o: { credit?: boolean; paid?: boolean; freight?: number; noStock?: boolean }) {
        const extras = (o.freight ?? 0) * RS;
        const { lines, totalValuePaisa } = allocateLandedCost([{ productId: product.id, qtyMilli: qty * 1000, colorId: null, supplierUnitCostPaisa: unit * RS }], extras);
        const p = await tx.purchase.create({ data: { supplierId: supplier.id, onCredit: o.credit, paidFrom: o.paid ? "CASH" : null, freightPaisa: extras, noStock: o.noStock } });
        if (!o.noStock) await applyAverageCost(tx, [], costLines(lines));
        await applyPurchaseEffects(tx, p, lines, totalValuePaisa);
        return p;
      }
      async function voidPurchase(id: string) {
        const p = await tx.purchase.findUniqueOrThrow({ where: { id }, include: { items: true } });
        if (!p.noStock) await applyAverageCost(tx, costLines(p.items), []);
        await voidPurchaseEffects(tx, p, "test");
      }
      // Clearing a cheque, as setChequeStatus does.
      async function settleCheque(id: string, status: "CLEARED" | "BOUNCED") {
        const c = await tx.cheque.update({ where: { id }, data: { status, accountId: status === "CLEARED" ? bank.id : null } });
        if (status === "CLEARED")
          await tx.moneyMovement.create({
            data: { accountId: bank.id, type: "CHEQUE_CLEAR", amountPaisa: c.direction === "RECEIVED" ? c.amountPaisa : -c.amountPaisa, note: `Cheque ${c.number} (${c.direction}) → bank` },
          });
      }

      console.log("\nOpening amounts are not profit");
      await step("opening cash 10,000", () => move("ADJUST", 10_000), { profit: 0, equity: 10_000, "Opening cash": 10_000 });
      await step("first stock count 100 × 100", () => hand("ADJUST", 100), { profit: 0, equity: 10_000, "Opening stock": 10_000 });
      await step("fixing that count before trading (−10)", () => hand("ADJUST", -10), { profit: 0, equity: -1_000, "Opening stock": -1_000 });
      await step("customer brings in 5,000 udhaar", async () => {
        customer = await tx.customer.create({ data: { name: customer.name, openingBalancePaisa: 5_000 * RS } });
      }, { profit: 0, equity: 5_000, "Opening customer dues": 5_000, "Customers owe you": 5_000 });

      console.log("\nBills and payments");
      await step("credit bill 10 × 150, Rs 100 off, 1 free sample", () => bill([{ qty: 10, rate: 150 }, { qty: 1, rate: 0, sample: true }], { discount: 100 }), { profit: 300, equity: 300, "Customers owe you": 1_400, "Stock at average": -1_100 });
      let paidBill!: { id: string };
      await step("bill 10 × 150 paid cash + cheque", async () => { paidBill = await bill([{ qty: 10, rate: 150 }], { pay: [{ method: "CASH", rs: 500 }, { method: "CHEQUE", rs: 1_000 }] }); }, { profit: 500, equity: 500, "Cheques in hand": 1_000, [cash.name]: 500 });
      const chq = (await tx.invoicePayment.findFirstOrThrow({ where: { invoiceId: paidBill.id, method: "CHEQUE" } })).chequeId!;
      await step("the cheque clears", () => settleCheque(chq, "CLEARED"), { profit: 0, equity: 0, "Cheques in hand": -1_000, [bank.name]: 1_000 });
      await step("that bill is voided", () => voidInvoiceTx(tx, paidBill.id, { userId: null, reason: "test" }), { profit: -500, equity: -500, "Stock at average": 1_000, [cash.name]: -500, [bank.name]: -1_000 });
      let pay!: { id: string; chequeId: string | null };
      await step("customer pays 2,000 cash", async () => { pay = await recordCustomerPaymentTx(tx, { customerId: customer.id, customerName: customer.name, amountPaisa: 2_000 * RS, method: "CASH" }); }, { profit: 0, equity: 0, "Customers owe you": -2_000 });
      await step("…and it is reversed", () => reverseCustomerPaymentTx(tx, pay.id), { profit: 0, equity: 0, "Customers owe you": 2_000 });
      await step("customer pays 700 by cheque", async () => { pay = await recordCustomerPaymentTx(tx, { customerId: customer.id, customerName: customer.name, amountPaisa: 700 * RS, method: "CHEQUE" }); }, { profit: 0, equity: 0, "Cheques in hand": 700, "Customers owe you": -700 });
      await step("…and it bounces", () => settleCheque(pay.chequeId!, "BOUNCED"), { profit: 0, equity: 0, "Cheques in hand": -700, "Customers owe you": 700 });
      await step("customer pays 10,000: more than owed", () => recordCustomerPaymentTx(tx, { customerId: customer.id, customerName: customer.name, amountPaisa: 10_000 * RS, method: "ONLINE" }), { profit: 0, equity: 0, "Customers owe you": -6_400, "Advances from customers": 3_600 });

      console.log("\nStock changed by hand (after trading began)");
      await step("2 samples from the Products page", () => hand("SAMPLE_OUT", -2), { profit: -200, equity: -200 });
      await step("3 broken", () => hand("ADJUST", -3, "Broken"), { profit: -300, equity: -300 });
      await step("1 found again", () => hand("ADJUST", 1, "Found"), { profit: 100, equity: 100 });
      await step("2 put back by hand, no return recorded", () => hand("RETURN_IN", 2), { profit: 200, equity: 200 });
      await step("a late count marked 'Opening stock'", () => hand("ADJUST", 4, "Opening stock, warehouse"), { profit: 0, equity: 400, "Opening stock": 400 });
      const st = await profit();
      check("samples and stock losses are separate lines", [st.samplesCostPaisa - start.p.samplesCostPaisa, st.stockLossPaisa - start.p.stockLossPaisa], [300 * RS, 0]);

      console.log("\nPurchases");
      const onHand = 90 - 10 - 1 - 2 - 3 + 1 + 2 + 4; // 81
      await step(`credit purchase ${onHand} × 200 doubles the average cost base`, () => purchase(onHand, 200, { credit: true }), { profit: 0, equity: 0, "You owe suppliers": 16_200, "Stock at average": 16_200 });
      check("average cost is now 150", await cost(), 150 * RS);
      let cashBuy!: { id: string };
      await step("cash purchase 10 × 150 with 100 freight", async () => { cashBuy = await purchase(10, 140, { paid: true, freight: 100 }); }, { profit: 0, equity: 0, "Stock at average": 1_500, [cash.name]: -1_500 });
      await step("…voided", () => voidPurchase(cashBuy.id), { profit: 0, equity: 0, "Stock at average": -1_500, [cash.name]: 1_500 });
      await step("credit purchase 10 × 140, 100 freight nobody is owed for", () => purchase(10, 140, { credit: true, freight: 100 }), { profit: 0, equity: 100, "Purchases: goods": 100 });
      await step("paying the supplier 1,000", async () => {
        const e = await tx.supplierLedgerEntry.create({ data: { supplierId: supplier.id, direction: "PAYMENT", amountPaisa: 1_000 * RS } });
        await tx.moneyMovement.create({ data: { accountId: cash.id, type: "SUPPLIER_PAYMENT", amountPaisa: -1_000 * RS, supplierEntryId: e.id } });
      }, { profit: 0, equity: 0, "You owe suppliers": -1_000 });

      console.log("\nReturns take back the cost at sale, not today's 150");
      const costs = await soldCosts(tx, customer.id, null, { productIds: [product.id], descriptions: [] });
      check("cost found on the customer's bill", costs.byProduct.get(product.id), 100 * RS);
      const other = await tx.customer.create({ data: { name: "verify-bs other" } });
      check("another customer's bill is not used", (await soldCosts(tx, other.id, null, { productIds: [product.id], descriptions: [] })).byProduct.size, 0);
      const ret = async (item: { productId: string | null; description?: string; qty: number; rate: number; costPaisa: number }) => {
        const n = await tx.creditNote.create({
          data: { customerId: customer.id, refundMethod: "CASH_REFUND", items: { create: [{ productId: item.productId, description: item.description, qtyMilli: item.qty * 1000, ratePaisa: item.rate * RS, unitCostPaisa: item.costPaisa }] } },
        });
        if (item.productId) await tx.stockMovement.create({ data: { productId: item.productId, type: "RETURN_IN", qtyMilli: item.qty * 1000, unitCostPaisa: item.costPaisa, creditNoteId: n.id } });
        await move("REFUND", -item.qty * item.rate);
      };
      // Profit undoes the sale exactly (−50 each). Stock is held at the average, so
      // the 50 between the two costs shows as re-priced stock.
      await step("return 2 sold at 150 (cost 100)", () => ret({ productId: product.id, qty: 2, rate: 150, costPaisa: costs.byProduct.get(product.id)! }), { profit: -100, equity: 0, "Stock re-priced": 100 });

      console.log("\nOutside goods, old bills, expenses, drawings, cheques");
      await step("bill 1 custom item 1,000 (cost 600)", () => bill([{ qty: 1, rate: 1_000, cost: 600, custom: "Motor 2HP" }]), { profit: 400, equity: 1_000, "Outside goods": 600 });
      await step("…its purchase, not added to stock", () => purchase(1, 600, { credit: true, noStock: true }), { profit: 0, equity: -600, "Outside goods": -600 });
      const named = await soldCosts(tx, customer.id, null, { productIds: [], descriptions: ["  motor 2hp "] });
      check("custom item's cost found by name", named.byDescription.get(itemKey("Motor 2HP")), 600 * RS);
      await step("the custom item comes back", () => ret({ productId: null, description: "Motor 2HP", qty: 1, rate: 1_000, costPaisa: 600 * RS }), { profit: -400, equity: -1_000, "Outside goods": -600 });
      await step("old paper bill 2 × 300 (cost 250)", () => bill([{ qty: 2, rate: 300, cost: 250 }], { old: true }), { profit: 100, equity: 600, "Goods on old": 500 });
      await step("old bill kept for the record only", () => bill([{ qty: 2, rate: 300, cost: 250 }], { old: true, status: "RECORD" }), { profit: 0, equity: 0 });
      await step("expense 250 from cash", async () => { await tx.expense.create({ data: { category: "Transport", amountPaisa: 250 * RS } }); await move("EXPENSE", -250); }, { profit: -250, equity: -250 });
      await step("older expense 80 with no account", () => tx.expense.create({ data: { category: "Transport", amountPaisa: 80 * RS } }), { profit: -80, equity: 0, "Expenses not taken": 80 });
      await step("personal expense 300", async () => { await tx.expense.create({ data: { category: "Personal", amountPaisa: 300 * RS, personal: true } }); await move("DRAWING", -300); }, { profit: 0, equity: -300, "Owner drawings": -300 });
      let loose!: { id: string };
      await step("cheque issued straight into the register", async () => { loose = await tx.cheque.create({ data: { number: "VBS1", bank: "x", amountPaisa: 400 * RS, chequeDate: new Date(), direction: "ISSUED" } }); }, { profit: 0, equity: 0 });
      await step("…clears", () => settleCheque(loose.id, "CLEARED"), { profit: 0, equity: -400, "Cheques cleared with": -400 });

      console.log("\nIt always balances, and damage is reported");
      const end = await snap();
      const add = (ls: { amountPaisa: number }[]) => ls.reduce((s, l) => s + l.amountPaisa, 0);
      check("assets = liabilities + listed equity lines", add(end.sheet.assets), add(end.sheet.liabilities) + add(end.sheet.equity) + add(end.sheet.oneSided));
      const lost = await tx.moneyMovement.findFirstOrThrow({ where: { type: "REFUND", amountPaisa: -300 * RS }, orderBy: { date: "desc" } });
      await tx.moneyMovement.delete({ where: { id: lost.id } });
      check("a deleted cash row shows as unexplained", (await getBalanceSheet()).unexplainedPaisa, 300 * RS);
      await tx.stockMovement.deleteMany({ where: { invoiceId: paidBill.id, type: "ADJUST" } });
      check("so does missing stock", (await getBalanceSheet()).unexplainedPaisa, -700 * RS);

      current = null;
      throw new Rollback();
    },
    { maxWait: 15_000, timeout: 120_000 }
  );
} catch (e) {
  if (!(e instanceof Rollback)) throw e;
}
check("no fixture data left behind", await base.customer.count({ where: { name: { startsWith: "verify-bs" } } }), 0);
await base.$disconnect();
console.log(failures ? `\n${failures} of ${checks} check(s) failed.` : `\nAll ${checks} checks passed.`);
process.exit(failures ? 1 : 0);
