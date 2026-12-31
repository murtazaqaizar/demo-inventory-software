import { prisma } from "@/lib/prisma";
import { num } from "@/lib/sql";
import { getAccountBalances } from "@/lib/money-accounts";
import { getCustomerLedgers } from "@/lib/receivables";
import { getSupplierBalances } from "@/lib/suppliers";
import { getIncomeStatement, resolvePeriod } from "@/lib/reports";
import { STOCK_ENTRY_KIND, STOCK_ENTRY_VALUE } from "@/lib/stock-entries";

// The balance sheet: what the shop owns, what it owes, and the owner's share.
//
// The app keeps single-entry records (bills, payments, stock, cash), not a
// double-entry journal. So the owner's equity is worked out twice:
//
//   1. as assets − liabilities, from today's balances, and
//   2. from where it came from: opening amounts + profit − drawings.
//
// The two differ wherever only one side of something was ever recorded, e.g. an
// old paper bill whose goods were never in stock. Each such cause is measured on
// its own and listed (`oneSided`). What is left after all of them is
// `unexplainedPaisa`: it must be zero, and anything else means a record is
// missing or damaged. It is shown, never hidden inside another figure.
//
// AS OF NOW ONLY. Average cost, bill status and bounced cheques are kept as they
// stand today with no history, so a sheet for a past date would be a guess.
// Nothing is filtered by date for the same reason: today's customer and bank
// balances count every entry, so profit must too.

export type SheetLine = { label: string; amountPaisa: number };
export type OneSidedLine = SheetLine & { why: string };

export type BalanceSheet = {
  asAt: Date;
  assets: SheetLine[];
  totalAssetsPaisa: number;
  liabilities: SheetLine[];
  totalLiabilitiesPaisa: number;
  equity: SheetLine[];
  oneSided: OneSidedLine[]; // non-zero causes only, plus "Unexplained" when not zero
  totalEquityPaisa: number; // always assets − liabilities
  unexplainedPaisa: number;
};

const EVER = { from: new Date(2000, 0, 1), to: new Date(2100, 0, 1) };
const sum = (lines: SheetLine[]) => lines.reduce((s, l) => s + l.amountPaisa, 0);
const nonZero = <T extends SheetLine>(lines: T[]) => lines.filter((l) => l.amountPaisa !== 0);

type Num = number | string | null;

export async function getBalanceSheet(): Promise<BalanceSheet> {
  const asAt = new Date();
  const year = resolvePeriod({ year: String(asAt.getFullYear()) });

  const [accounts, customers, suppliers, profitEver, profitYear, moneyRows, stockRows, stockNow, ledgerRows, billCosts, returnCosts, cheques] =
    await Promise.all([
      getAccountBalances(),
      getCustomerLedgers(),
      getSupplierBalances(),
      getIncomeStatement(EVER.from, EVER.to),
      getIncomeStatement(year.from, year.to),
      // Cash and bank movements by what they were for. A purchase for an outside
      // sale (noStock) is kept apart: it never became stock. Money a bill paid out
      // for an outside item (invoiceId) is the same thing without the purchase.
      prisma.$queryRaw<{ type: string; purchase: boolean; outside: boolean; amount: Num }[]>`
        SELECT mm."type"::text AS "type", (mm."purchaseId" IS NOT NULL OR mm."invoiceId" IS NOT NULL) AS "purchase",
               (COALESCE(p."noStock", false) OR mm."invoiceId" IS NOT NULL) AS "outside", SUM(mm."amountPaisa") AS "amount"
        FROM "MoneyMovement" mm
        LEFT JOIN "Purchase" p ON p."id" = mm."purchaseId"
        GROUP BY 1, 2, 3
      `,
      prisma.$queryRaw<{ kind: string; value: Num }[]>`
        SELECT x."kind", SUM(x."value") AS "value"
        FROM (SELECT ${STOCK_ENTRY_KIND} AS "kind", ${STOCK_ENTRY_VALUE} AS "value" FROM "StockMovement" m) x
        GROUP BY x."kind"
      `,
      // Every product, hidden ones too: hidden stock is still owned.
      prisma.$queryRaw<{ value: Num }[]>`
        SELECT SUM(ROUND(s."qty"::numeric * p."latestCostPaisa" / 1000)) AS "value"
        FROM (SELECT "productId", SUM("qtyMilli") AS "qty" FROM "StockMovement" GROUP BY 1) s
        JOIN "Product" p ON p."id" = s."productId"
      `,
      // A charge that belongs to no purchase is money owed from before the app.
      // (Old purchase charges carry only a "Purchase …" note.)
      prisma.$queryRaw<{ kind: string; amount: Num }[]>`
        SELECT CASE
                 WHEN e."direction" = 'PAYMENT' THEN 'payment'
                 WHEN COALESCE(p."noStock", false) THEN 'outside'
                 WHEN e."purchaseId" IS NOT NULL OR e."note" LIKE 'Purchase %' THEN 'purchase'
                 ELSE 'opening'
               END AS "kind", SUM(e."amountPaisa") AS "amount"
        FROM "SupplierLedgerEntry" e
        LEFT JOIN "Purchase" p ON p."id" = e."purchaseId"
        GROUP BY 1
      `,
      // Cost on bills whose goods never came out of stock.
      prisma.$queryRaw<{ old: Num; custom: Num }[]>`
        SELECT SUM(CASE WHEN i."isOld" THEN ROUND(it."qtyMilli"::numeric * it."unitCostPaisa" / 1000) ELSE 0 END) AS "old",
               SUM(CASE WHEN NOT i."isOld" AND it."productId" IS NULL
                        THEN ROUND(it."qtyMilli"::numeric * it."unitCostPaisa" / 1000) ELSE 0 END) AS "custom"
        FROM "InvoiceItem" it
        JOIN "Invoice" i ON i."id" = it."invoiceId"
        WHERE i."status" = 'ACTIVE'
      `,
      prisma.$queryRaw<{ custom: Num }[]>`
        SELECT SUM(ROUND(ci."qtyMilli"::numeric * ci."unitCostPaisa" / 1000)) AS "custom"
        FROM "CreditNoteItem" ci WHERE ci."productId" IS NULL
      `,
      // inHand: cheques customers paid with that have not cleared. They already
      // came off the customer's balance but are not in the bank yet.
      // alone: cleared cheques typed straight into the register, tied to nobody.
      prisma.$queryRaw<{ inHand: Num; alone: Num }[]>`
        SELECT SUM(CASE WHEN c."status" = 'PENDING' AND (i."status" = 'ACTIVE' OR (pm."id" IS NOT NULL AND pm."reversedAt" IS NULL))
                        THEN c."amountPaisa" ELSE 0 END) AS "inHand",
               SUM(CASE WHEN c."status" = 'CLEARED' AND ip."id" IS NULL AND pm."id" IS NULL
                        THEN CASE WHEN c."direction" = 'RECEIVED' THEN c."amountPaisa" ELSE -c."amountPaisa" END ELSE 0 END) AS "alone"
        FROM "Cheque" c
        LEFT JOIN "InvoicePayment" ip ON ip."chequeId" = c."id"
        LEFT JOIN "Invoice" i ON i."id" = ip."invoiceId"
        LEFT JOIN "Payment" pm ON pm."chequeId" = c."id"
      `,
    ]);

  // --- What the shop owns and owes ------------------------------------------

  const customerBalances = [...customers.values()];
  const customersOwe = customerBalances.reduce((s, c) => s + Math.max(0, c.balancePaisa), 0);
  const customerAdvances = customerBalances.reduce((s, c) => s + Math.max(0, -c.balancePaisa), 0);
  const supplierBalances = [...suppliers.values()];
  const owedToSuppliers = supplierBalances.reduce((s, b) => s + Math.max(0, b), 0);
  const supplierAdvances = supplierBalances.reduce((s, b) => s + Math.max(0, -b), 0);
  const stockValue = num(stockNow[0]?.value);

  const assets: SheetLine[] = [
    ...accounts.filter((a) => a.active || a.balancePaisa !== 0).map((a) => ({ label: a.name, amountPaisa: a.balancePaisa })),
    ...nonZero([{ label: "Cheques in hand, not cleared yet", amountPaisa: num(cheques[0]?.inHand) }]),
    { label: "Customers owe you", amountPaisa: customersOwe },
    ...nonZero([{ label: "Advances paid to suppliers", amountPaisa: supplierAdvances }]),
    { label: "Stock at average cost", amountPaisa: stockValue },
  ];
  const liabilities: SheetLine[] = [
    { label: "You owe suppliers", amountPaisa: owedToSuppliers },
    ...nonZero([{ label: "Advances from customers", amountPaisa: customerAdvances }]),
  ];
  const totalAssetsPaisa = sum(assets);
  const totalLiabilitiesPaisa = sum(liabilities);
  const totalEquityPaisa = totalAssetsPaisa - totalLiabilitiesPaisa;

  // --- Where the owner's share came from ------------------------------------

  const money = (match: (r: { type: string; purchase: boolean; outside: boolean }) => boolean) =>
    moneyRows.filter(match).reduce((s, r) => s + num(r.amount), 0);
  const moved = (type: string) => money((r) => r.type === type);
  const stock = (kind: string) => num(stockRows.find((r) => r.kind === kind)?.value);
  const ledger = (kind: string) => num(ledgerRows.find((r) => r.kind === kind)?.amount);

  const equity: SheetLine[] = [
    { label: "Opening cash & bank, and balance corrections", amountPaisa: moved("ADJUST") },
    { label: "Opening stock", amountPaisa: stock("opening") },
    ...nonZero([
      { label: "Opening customer dues", amountPaisa: customerBalances.reduce((s, c) => s + c.openingPaisa, 0) },
      { label: "Opening supplier dues", amountPaisa: -ledger("opening") },
      { label: "Profit from other years", amountPaisa: profitEver.statement.netPaisa - profitYear.statement.netPaisa },
    ]),
    { label: `Net profit ${year.label}`, amountPaisa: profitYear.statement.netPaisa },
    { label: "Owner drawings", amountPaisa: moved("DRAWING") },
  ];

  const allStockEntries = stockRows.reduce((s, r) => s + num(r.value), 0);
  const causes: OneSidedLine[] = [
    {
      label: "Stock re-priced",
      amountPaisa: stockValue - allStockEntries,
      why: "Stock is valued at today's average cost. It moves when a purchase costs more or less, or when a product's cost is edited.",
    },
    {
      label: "Purchases: goods received against money recorded",
      amountPaisa:
        stock("purchase") +
        money((r) => !r.outside && (r.purchase || r.type === "SUPPLIER_PAYMENT")) +
        ledger("payment") -
        ledger("purchase"),
      why: "Freight and duty on a credit purchase, or a purchase saved without saying who was paid: the goods came in, but the money was not recorded. Also paisa rounding of the cost per piece.",
    },
    {
      label: "Outside goods: cost on bills against purchases",
      amountPaisa: num(billCosts[0]?.custom) - num(returnCosts[0]?.custom) + money((r) => r.purchase && r.outside) - ledger("outside"),
      why: "Custom items on bills took their cost off profit, but the money was not ticked as paid on the bill and no matching purchase was recorded.",
    },
    {
      label: "Goods on old paper bills",
      amountPaisa: num(billCosts[0]?.old),
      why: "Old bills count their cost in profit but never took anything out of stock.",
    },
    {
      label: "Expenses not taken from any account",
      amountPaisa: moved("EXPENSE") + profitEver.statement.expensesPaisa,
      why: "Older expenses saved before the app asked which account paid them.",
    },
    {
      label: "Cheques cleared with no customer or supplier",
      amountPaisa: num(cheques[0]?.alone),
      why: "Cheques typed straight into the register moved the bank balance, but nobody's account.",
    },
  ];
  const unexplainedPaisa = totalEquityPaisa - sum(equity) - sum(causes);
  const oneSided = nonZero([
    ...causes,
    {
      label: "Unexplained difference",
      amountPaisa: unexplainedPaisa,
      why: "The records do not account for this amount. Something is missing or was changed outside the app.",
    },
  ]);

  return { asAt, assets, totalAssetsPaisa, liabilities, totalLiabilitiesPaisa, equity, oneSided, totalEquityPaisa, unexplainedPaisa };
}
