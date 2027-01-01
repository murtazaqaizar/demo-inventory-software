import { prisma } from "@/lib/prisma";
import { lineAmount } from "@/lib/qty";
import { Prisma } from "@/generated/prisma/client";
import { num } from "@/lib/sql";

// Single source of truth for what customers owe.
//
// Model: every ACTIVE invoice is a charge on the customer. Money received at billing
// time is recorded in InvoicePayment (so a bill can be split), later lump sums are
// Payment rows, and returns credited to the account are CreditNotes.
//
//   balance = opening
//           + Σ active invoice totals
//           − Σ invoice payments
//           − Σ lump-sum payments
//           − Σ credit notes credited to account
//
// Voided invoices are excluded entirely (improvement 2).
//
// A payment made by a cheque that BOUNCED was never received, so it is left out
// of every "paid" sum — the customer owes that money again. Pending and cleared
// cheques count as paid, as they always have.
//
// PERFORMANCE: these sums are done by Postgres, not by pulling the whole sales
// history into Node. The old version ran `invoice.findMany({ status: ACTIVE })`
// with every line item and payment included on every dashboard / customer-list
// render, so page time grew with total history forever. Everything below returns
// one row per customer (or per unpaid invoice) instead.

// qtyMilli = thousandths of the line's unit; rounding matches the SQL sums below.
export function lineTotal(it: { ratePaisa: number; qtyMilli: number; isSample?: boolean }) {
  return it.isSample ? 0 : lineAmount(it.qtyMilli, it.ratePaisa);
}

export function sumLines(items: { ratePaisa: number; qtyMilli: number; isSample?: boolean }[]) {
  return items.reduce((s, it) => s + lineTotal(it), 0);
}

// What a bill (or quotation) charges: its lines less its whole-bill discount
// (client request 2026-12-12). Use this, not sumLines, for any bill's total.
export function docTotal(doc: {
  items: { ratePaisa: number; qtyMilli: number; isSample?: boolean }[];
  discountPaisa: number;
}) {
  return sumLines(doc.items) - doc.discountPaisa;
}

/** Percent text for a stored discount: 1050 → "10.5%". Only bills saved
 * 2026-12-12 to 2026-12-18 have one; newer discounts are a rupee amount. */
export const discountLabel = (bps: number) => `${Number((bps / 100).toFixed(2))}%`;

/**
 * Bill lines with each line's share of the bill's discount, as a table to put
 * in place of "InvoiceItem" in a query: `FROM ${INVOICE_ITEMS_NET} it`. Adds
 * "netPaisa" = the line's amount less its share (0 for a free sample). Shares
 * are split by amount and rounded on the running total, so a bill's shares add
 * up to exactly its discountPaisa. Reports that go line by line (income
 * statement, sales by brand) use this so they agree with what customers owe.
 */
export const INVOICE_ITEMS_NET = Prisma.sql`(
  SELECT l.*,
         l."amt" - CASE WHEN l."sub" > 0
           THEN ROUND(l."disc"::numeric * l."cum" / l."sub") - ROUND(l."disc"::numeric * (l."cum" - l."amt") / l."sub")
           ELSE 0 END AS "netPaisa"
  FROM (
    SELECT x.*, di."discountPaisa" AS "disc",
           SUM(x."amt") OVER (PARTITION BY x."invoiceId" ORDER BY x."id" COLLATE "C" ROWS UNBOUNDED PRECEDING) AS "cum",
           SUM(x."amt") OVER (PARTITION BY x."invoiceId") AS "sub"
    FROM (
      SELECT ii.*, CASE WHEN ii."isSample" THEN 0 ELSE ROUND(ii."qtyMilli"::numeric * ii."ratePaisa" / 1000) END AS "amt"
      FROM "InvoiceItem" ii
    ) x
    JOIN "Invoice" di ON di."id" = x."invoiceId"
  ) l
)`;

// Money received on a bill or as a lump sum, ignoring bounced cheques. Callers
// that use it must load `cheque: { select: { status: true } }` with the payments.
export type CountedPayment = { amountPaisa: number; cheque?: { status: string } | null };
export function isBounced(p: CountedPayment) {
  return p.cheque?.status === "BOUNCED";
}
export function sumPaid(payments: CountedPayment[]) {
  return payments.reduce((s, p) => s + (isBounced(p) ? 0 : p.amountPaisa), 0);
}
// Prisma `include` for payments, so `sumPaid` can see the cheque status.
export const PAYMENTS_WITH_CHEQUE = { include: { cheque: { select: { status: true, number: true } } } } as const;
// Prisma `where` for lump-sum Payment rows that count: really arrived (cheque not
// bounced) and not reversed as a mistake.
export const PAYMENT_NOT_BOUNCED = {
  reversedAt: null,
  OR: [{ chequeId: null }, { cheque: { status: { not: "BOUNCED" as const } } }],
};
// A lump-sum payment that counts toward what the customer has paid.
export function paymentCounts(p: CountedPayment & { reversedAt?: Date | null }) {
  return !p.reversedAt && !isBounced(p);
}

export type CustomerLedger = {
  customerId: string;
  openingPaisa: number;
  chargedPaisa: number;
  paidPaisa: number;
  creditedPaisa: number;
  balancePaisa: number;
};

type LedgerRow = {
  customerId: string;
  opening: number | string;
  charged: number | string;
  paidAtBilling: number | string;
  paidLumpSum: number | string;
  credited: number | string;
};

// `customerIds` scopes the whole computation — pass the ids actually on screen and
// Postgres only touches those customers' rows. Omit it for a full receivables sweep.
export async function getCustomerLedgers(
  customerIds?: string[]
): Promise<Map<string, CustomerLedger>> {
  if (customerIds && customerIds.length === 0) return new Map();

  const scopeCustomer = customerIds
    ? Prisma.sql`WHERE c."id" IN (${Prisma.join(customerIds)})`
    : Prisma.empty;
  const scopeInvoice = customerIds
    ? Prisma.sql`AND i."customerId" IN (${Prisma.join(customerIds)})`
    : Prisma.empty;
  const scopePayment = customerIds
    ? Prisma.sql`AND p."customerId" IN (${Prisma.join(customerIds)})`
    : Prisma.empty;
  const scopeCreditNote = customerIds
    ? Prisma.sql`AND n."customerId" IN (${Prisma.join(customerIds)})`
    : Prisma.empty;

  const rows = await prisma.$queryRaw<LedgerRow[]>`
    SELECT
      c."id"                        AS "customerId",
      c."openingBalancePaisa"       AS "opening",
      COALESCE(ch."charged", 0)     AS "charged",
      COALESCE(ip."paid", 0)        AS "paidAtBilling",
      COALESCE(pm."paid", 0)        AS "paidLumpSum",
      COALESCE(cn."credited", 0)    AS "credited"
    FROM "Customer" c
    LEFT JOIN (
      -- Each bill's lines, less its discount (taken once per bill).
      SELECT i."customerId",
             SUM(COALESCE(t."lines", 0) - i."discountPaisa") AS "charged"
      FROM "Invoice" i
      LEFT JOIN (
        SELECT it."invoiceId",
               SUM(CASE WHEN it."isSample" THEN 0 ELSE ROUND(it."qtyMilli"::numeric * it."ratePaisa" / 1000) END) AS "lines"
        FROM "InvoiceItem" it
        GROUP BY it."invoiceId"
      ) t ON t."invoiceId" = i."id"
      WHERE i."status" = 'ACTIVE' ${scopeInvoice}
      GROUP BY i."customerId"
    ) ch ON ch."customerId" = c."id"
    LEFT JOIN (
      SELECT i."customerId", SUM(p."amountPaisa") AS "paid"
      FROM "Invoice" i
      JOIN "InvoicePayment" p ON p."invoiceId" = i."id"
      LEFT JOIN "Cheque" chq ON chq."id" = p."chequeId"
      WHERE i."status" = 'ACTIVE' AND chq."status" IS DISTINCT FROM 'BOUNCED' ${scopeInvoice}
      GROUP BY i."customerId"
    ) ip ON ip."customerId" = c."id"
    LEFT JOIN (
      SELECT p."customerId", SUM(p."amountPaisa") AS "paid"
      FROM "Payment" p
      LEFT JOIN "Cheque" chq ON chq."id" = p."chequeId"
      WHERE chq."status" IS DISTINCT FROM 'BOUNCED' AND p."reversedAt" IS NULL ${scopePayment}
      GROUP BY p."customerId"
    ) pm ON pm."customerId" = c."id"
    LEFT JOIN (
      SELECT n."customerId", SUM(ROUND(ci."qtyMilli"::numeric * ci."ratePaisa" / 1000)) AS "credited"
      FROM "CreditNote" n
      JOIN "CreditNoteItem" ci ON ci."creditNoteId" = n."id"
      WHERE n."refundMethod" = 'CREDIT_TO_ACCOUNT' ${scopeCreditNote}
      GROUP BY n."customerId"
    ) cn ON cn."customerId" = c."id"
    ${scopeCustomer}
  `;

  const map = new Map<string, CustomerLedger>();
  for (const r of rows) {
    const openingPaisa = num(r.opening);
    const chargedPaisa = num(r.charged);
    const paidPaisa = num(r.paidAtBilling) + num(r.paidLumpSum);
    const creditedPaisa = num(r.credited);
    map.set(r.customerId, {
      customerId: r.customerId,
      openingPaisa,
      chargedPaisa,
      paidPaisa,
      creditedPaisa,
      balancePaisa: openingPaisa + chargedPaisa - paidPaisa - creditedPaisa,
    });
  }
  return map;
}

export async function getCustomerBalances(customerIds?: string[]): Promise<Map<string, number>> {
  const ledgers = await getCustomerLedgers(customerIds);
  const out = new Map<string, number>();
  for (const [id, l] of ledgers) out.set(id, l.balancePaisa);
  return out;
}

export async function getCustomerBalance(customerId: string): Promise<number> {
  return (await getCustomerBalances([customerId])).get(customerId) ?? 0;
}

// Total owed across every credit customer (a hidden one still owes, and "Who owes
// me" lists them), as one scalar from Postgres —
// so the customers list doesn't have to load every customer just to print a footer.
//
// Only customers who OWE count. A customer in advance (paid more than billed) is
// money we hold for them, not a negative receivable — netting it off would hide
// what everyone else still owes.
export async function getTotalReceivable(): Promise<number> {
  const rows = await prisma.$queryRaw<{ total: number | string | null }[]>`
    SELECT SUM(GREATEST(0,
      c."openingBalancePaisa"
      + COALESCE((
          SELECT SUM(CASE WHEN it."isSample" THEN 0 ELSE ROUND(it."qtyMilli"::numeric * it."ratePaisa" / 1000) END)
          FROM "Invoice" i
          JOIN "InvoiceItem" it ON it."invoiceId" = i."id"
          WHERE i."customerId" = c."id" AND i."status" = 'ACTIVE'
        ), 0)
      - COALESCE((
          SELECT SUM(i."discountPaisa")
          FROM "Invoice" i
          WHERE i."customerId" = c."id" AND i."status" = 'ACTIVE'
        ), 0)
      - COALESCE((
          SELECT SUM(p."amountPaisa")
          FROM "Invoice" i
          JOIN "InvoicePayment" p ON p."invoiceId" = i."id"
          LEFT JOIN "Cheque" chq ON chq."id" = p."chequeId"
          WHERE i."customerId" = c."id" AND i."status" = 'ACTIVE' AND chq."status" IS DISTINCT FROM 'BOUNCED'
        ), 0)
      - COALESCE((
          SELECT SUM(p."amountPaisa") FROM "Payment" p
          LEFT JOIN "Cheque" chq ON chq."id" = p."chequeId"
          WHERE p."customerId" = c."id" AND chq."status" IS DISTINCT FROM 'BOUNCED' AND p."reversedAt" IS NULL
        ), 0)
      - COALESCE((
          SELECT SUM(ROUND(ci."qtyMilli"::numeric * ci."ratePaisa" / 1000))
          FROM "CreditNote" n
          JOIN "CreditNoteItem" ci ON ci."creditNoteId" = n."id"
          WHERE n."customerId" = c."id" AND n."refundMethod" = 'CREDIT_TO_ACCOUNT'
        ), 0)
    )) AS "total"
    FROM "Customer" c
    WHERE c."isCashCustomer" = false
  `;
  return num(rows[0]?.total);
}

// ---------------------------------------------------------------------------
// Later payments against bills (client C, 2026-10-13)
//
// Money taken after the bill — a lump-sum Payment on the customer's account, or a
// return credited to the account — is not tied to any one bill. Without this, a
// bill paid off later still showed its old "owing" amount even though the
// customer's balance was settled. The credit is applied the same way aging does
// it: opening balance first, then the oldest unpaid bills.
//
// Returns invoiceId → paisa settled after billing. Only bills that received some
// later credit appear in the map.
// ---------------------------------------------------------------------------

type OpenBillRow = { id: string; customerId: string; outstanding: number | string };

// Bills a payment was received against (client request 2026-12-08) come first:
// each linked amount settles its own bill, up to what that bill still owes.
// Everything else (unlinked payments, linked money whose bill was voided or is
// already covered, returns credited to the account, a negative opening = an
// advance from day one) is free credit, applied to the opening balance first
// and then to the oldest bills.
//
// `bills` must be one customer's still-unpaid bills (after money taken at
// billing), oldest first. Pure, so the order of settling can be tested directly.
export function settleBills(
  openingPaisa: number,
  bills: { id: string; outstanding: number }[],
  linked: Map<string, number>,
  totalCreditPaisa: number
): { paid: Map<string, number>; openingLeft: number } {
  const paid = new Map<string, number>();
  let usedByLinks = 0;
  for (const b of bills) {
    const use = Math.min(Math.max(0, linked.get(b.id) ?? 0), b.outstanding);
    if (use > 0) {
      paid.set(b.id, use);
      usedByLinks += use;
    }
  }
  let free = Math.max(0, totalCreditPaisa - usedByLinks) + Math.max(0, -openingPaisa);
  const onOpening = Math.min(free, Math.max(0, openingPaisa));
  free -= onOpening;
  for (const b of bills) {
    if (free <= 0) break;
    const left = b.outstanding - (paid.get(b.id) ?? 0);
    if (left <= 0) continue;
    const use = Math.min(free, left);
    paid.set(b.id, (paid.get(b.id) ?? 0) + use);
    free -= use;
  }
  return { paid, openingLeft: Math.max(0, openingPaisa) - onOpening };
}

// invoiceId → paisa of later payments linked to that ACTIVE bill. Only payments
// that still count: not reversed, and not a bounced cheque (same rule as balances).
async function getLinkedByInvoice(customerIds?: string[]): Promise<Map<string, number>> {
  const scope = customerIds ? Prisma.sql`AND i."customerId" IN (${Prisma.join(customerIds)})` : Prisma.empty;
  const rows = await prisma.$queryRaw<{ invoiceId: string; linked: number | string }[]>`
    SELECT a."invoiceId", SUM(a."amountPaisa") AS "linked"
    FROM "PaymentAllocation" a
    JOIN "Invoice" i ON i."id" = a."invoiceId"
    -- A bill moved to another customer is not settled by the old one's payment.
    JOIN "Payment" p ON p."id" = a."paymentId" AND p."customerId" = i."customerId"
    LEFT JOIN "Cheque" chq ON chq."id" = p."chequeId"
    WHERE i."status" = 'ACTIVE' AND p."reversedAt" IS NULL
      AND chq."status" IS DISTINCT FROM 'BOUNCED' ${scope}
    GROUP BY a."invoiceId"
  `;
  return new Map(rows.map((r) => [r.invoiceId, num(r.linked)]));
}

export async function getLaterPaidByInvoice(customerIds?: string[]): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (customerIds && customerIds.length === 0) return result;
  const ids = customerIds ? [...new Set(customerIds)] : undefined;

  const scopeInvoice = ids ? Prisma.sql`AND i."customerId" IN (${Prisma.join(ids)})` : Prisma.empty;
  const scopeCreditNote = ids ? Prisma.sql`AND n."customerId" IN (${Prisma.join(ids)})` : Prisma.empty;

  const [customers, openBills, payments, creditNotes, linked] = await Promise.all([
    prisma.customer.findMany({
      where: ids ? { id: { in: ids } } : {},
      select: { id: true, openingBalancePaisa: true },
    }),
    prisma.$queryRaw<OpenBillRow[]>`
      SELECT x."id", x."customerId", x."outstanding"
      FROM (
        SELECT i."id", i."customerId", i."date", i."number",
               COALESCE(t."total", 0) - i."discountPaisa" - COALESCE(p."paid", 0) AS "outstanding"
        FROM "Invoice" i
        LEFT JOIN (
          SELECT it."invoiceId",
                 SUM(CASE WHEN it."isSample" THEN 0 ELSE ROUND(it."qtyMilli"::numeric * it."ratePaisa" / 1000) END) AS "total"
          FROM "InvoiceItem" it
          GROUP BY it."invoiceId"
        ) t ON t."invoiceId" = i."id"
        LEFT JOIN (
          SELECT ip."invoiceId", SUM(ip."amountPaisa") AS "paid"
          FROM "InvoicePayment" ip
          LEFT JOIN "Cheque" chq ON chq."id" = ip."chequeId"
          WHERE chq."status" IS DISTINCT FROM 'BOUNCED'
          GROUP BY ip."invoiceId"
        ) p ON p."invoiceId" = i."id"
        WHERE i."status" = 'ACTIVE' ${scopeInvoice}
      ) x
      WHERE x."outstanding" > 0
      ORDER BY x."date" ASC, x."number" ASC
    `,
    prisma.payment.groupBy({
      by: ["customerId"],
      where: { ...(ids ? { customerId: { in: ids } } : {}), ...PAYMENT_NOT_BOUNCED },
      _sum: { amountPaisa: true },
    }),
    prisma.$queryRaw<{ customerId: string; credited: number | string }[]>`
      SELECT n."customerId", SUM(ROUND(ci."qtyMilli"::numeric * ci."ratePaisa" / 1000)) AS "credited"
      FROM "CreditNote" n
      JOIN "CreditNoteItem" ci ON ci."creditNoteId" = n."id"
      WHERE n."refundMethod" = 'CREDIT_TO_ACCOUNT' ${scopeCreditNote}
      GROUP BY n."customerId"
    `,
    getLinkedByInvoice(ids),
  ]);

  const credit = new Map<string, number>();
  for (const p of payments) credit.set(p.customerId, p._sum.amountPaisa ?? 0);
  for (const cn of creditNotes) credit.set(cn.customerId, (credit.get(cn.customerId) ?? 0) + num(cn.credited));

  const billsByCustomer = new Map<string, { id: string; outstanding: number }[]>();
  for (const b of openBills) {
    const arr = billsByCustomer.get(b.customerId) ?? [];
    arr.push({ id: b.id, outstanding: num(b.outstanding) });
    billsByCustomer.set(b.customerId, arr);
  }

  // Linked bills first, then the opening balance (a NEGATIVE opening is an advance
  // from day one and adds to the credit), then the oldest bills. See settleBills.
  for (const c of customers) {
    const { paid } = settleBills(c.openingBalancePaisa, billsByCustomer.get(c.id) ?? [], linked, credit.get(c.id) ?? 0);
    for (const [id, amt] of paid) result.set(id, amt);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Aging (improvement 7)
//
// Payments linked to bills settle those bills; the rest of the credit goes to the
// OLDEST outstanding invoices first (FIFO). What's left is bucketed by invoice age.
// ---------------------------------------------------------------------------

export type AgingBuckets = {
  current: number; // 0-30 days
  d30: number; // 31-60
  d60: number; // 61-90
  d90: number; // 90+ (includes opening balance)
  total: number;
};

export type CustomerAging = AgingBuckets & {
  customerId: string;
  name: string;
  phone: string | null;
  creditLimitPaisa: number;
  overLimit: boolean;
  oldestDays: number | null;
};

function bucketFor(days: number): keyof Omit<AgingBuckets, "total"> {
  if (days <= 30) return "current";
  if (days <= 60) return "d30";
  if (days <= 90) return "d60";
  return "d90";
}

type OpenInvoiceRow = {
  id: string;
  customerId: string;
  number: number;
  date: Date;
  isOld: boolean;
  oldBillNo: string | null;
  total: number | string;
  outstanding: number | string;
};

// ---------------------------------------------------------------------------
// Outstanding bills, bill by bill (client request 2026-12-10)
//
// "Who owes me" party-wise, one row per unpaid bill: date, number, amount, what
// is still owed and how many days it has been out. The same settling as aging
// (linked payments first, then opening balance, then oldest bills), so the two
// always agree; getAging below buckets these same rows.
// ---------------------------------------------------------------------------

export type OutstandingBill = {
  id: string;
  number: number;
  isOld: boolean;
  oldBillNo: string | null;
  date: Date;
  totalPaisa: number; // the bill's amount
  balancePaisa: number; // still owed on it
  days: number; // days since the bill date
};

export type CustomerOutstanding = {
  customerId: string;
  name: string;
  phone: string | null;
  creditLimitPaisa: number;
  openingLeftPaisa: number; // opening balance not yet paid off
  bills: OutstandingBill[]; // oldest first
  totalPaisa: number;
};

/**
 * Days since a bill, counted in the shop's calendar days: a bill from last night
 * is 1 day old in the morning. The server runs on the shop's time (instrumentation.ts).
 */
export function billAgeDays(date: Date, asOf: Date = new Date()): number {
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.max(0, Math.round((day(asOf) - day(date)) / 86_400_000));
}

export async function getOutstandingBills(asOf: Date = new Date()): Promise<CustomerOutstanding[]> {
  return outstandingOf(false, asOf);
}

/**
 * Walk-in bills that still owe, e.g. after the cheque paid on one bounced. They
 * are on the balance sheet but belong to no named customer, so "Who owes me"
 * shows them apart. Null when there are none.
 */
export async function getWalkInOutstanding(asOf: Date = new Date()): Promise<CustomerOutstanding | null> {
  return (await outstandingOf(true, asOf))[0] ?? null;
}

async function outstandingOf(isCashCustomer: boolean, asOf: Date): Promise<CustomerOutstanding[]> {
  const [customers, openInvoices, payments, creditNotes, linked] = await Promise.all([
    prisma.customer.findMany({
      where: { isCashCustomer },
      select: { id: true, name: true, phone: true, openingBalancePaisa: true, creditLimitPaisa: true },
    }),
    // One row per *still-unpaid* bill, already netted off in Postgres. Bills that
    // were fully paid at billing time never need to leave the database.
    prisma.$queryRaw<OpenInvoiceRow[]>`
      SELECT x."id", x."customerId", x."number", x."date", x."isOld", x."oldBillNo", x."total", x."outstanding"
      FROM (
        SELECT i."id",
               i."customerId",
               i."date",
               i."number",
               i."isOld",
               i."oldBillNo",
               COALESCE(t."total", 0) - i."discountPaisa" AS "total",
               COALESCE(t."total", 0) - i."discountPaisa" - COALESCE(p."paid", 0) AS "outstanding"
        FROM "Invoice" i
        JOIN "Customer" c ON c."id" = i."customerId" AND c."isCashCustomer" = ${isCashCustomer}
        LEFT JOIN (
          SELECT it."invoiceId",
                 SUM(CASE WHEN it."isSample" THEN 0 ELSE ROUND(it."qtyMilli"::numeric * it."ratePaisa" / 1000) END) AS "total"
          FROM "InvoiceItem" it
          GROUP BY it."invoiceId"
        ) t ON t."invoiceId" = i."id"
        LEFT JOIN (
          SELECT ip."invoiceId", SUM(ip."amountPaisa") AS "paid"
          FROM "InvoicePayment" ip
          LEFT JOIN "Cheque" chq ON chq."id" = ip."chequeId"
          WHERE chq."status" IS DISTINCT FROM 'BOUNCED'
          GROUP BY ip."invoiceId"
        ) p ON p."invoiceId" = i."id"
        WHERE i."status" = 'ACTIVE'
      ) x
      WHERE x."outstanding" > 0
      ORDER BY x."date" ASC, x."number" ASC
    `,
    prisma.payment.groupBy({ by: ["customerId"], where: PAYMENT_NOT_BOUNCED, _sum: { amountPaisa: true } }),
    prisma.$queryRaw<{ customerId: string; credited: number | string }[]>`
      SELECT n."customerId", SUM(ROUND(ci."qtyMilli"::numeric * ci."ratePaisa" / 1000)) AS "credited"
      FROM "CreditNote" n
      JOIN "CreditNoteItem" ci ON ci."creditNoteId" = n."id"
      WHERE n."refundMethod" = 'CREDIT_TO_ACCOUNT'
      GROUP BY n."customerId"
    `,
    getLinkedByInvoice(),
  ]);

  const unallocated = new Map<string, number>();
  for (const p of payments) unallocated.set(p.customerId, p._sum.amountPaisa ?? 0);
  for (const cn of creditNotes) {
    unallocated.set(cn.customerId, (unallocated.get(cn.customerId) ?? 0) + num(cn.credited));
  }

  const invByCustomer = new Map<string, OpenInvoiceRow[]>();
  for (const inv of openInvoices) {
    const arr = invByCustomer.get(inv.customerId) ?? [];
    arr.push(inv);
    invByCustomer.set(inv.customerId, arr);
  }

  const result: CustomerOutstanding[] = [];
  for (const c of customers) {
    // Bills a payment was received against first, then opening balance, then oldest bills.
    const invoices = invByCustomer.get(c.id) ?? [];
    const { paid, openingLeft } = settleBills(
      c.openingBalancePaisa,
      invoices.map((inv) => ({ id: inv.id, outstanding: num(inv.outstanding) })),
      linked,
      unallocated.get(c.id) ?? 0
    );

    const bills: OutstandingBill[] = [];
    for (const inv of invoices) {
      const balancePaisa = num(inv.outstanding) - (paid.get(inv.id) ?? 0);
      if (balancePaisa <= 0) continue;
      bills.push({
        id: inv.id,
        number: inv.number,
        isOld: inv.isOld,
        oldBillNo: inv.oldBillNo,
        date: inv.date,
        totalPaisa: num(inv.total),
        balancePaisa,
        days: billAgeDays(inv.date, asOf),
      });
    }

    const totalPaisa = openingLeft + bills.reduce((s, b) => s + b.balancePaisa, 0);
    if (totalPaisa === 0) continue; // only customers who owe

    result.push({
      customerId: c.id,
      name: c.name,
      phone: c.phone,
      creditLimitPaisa: c.creditLimitPaisa,
      openingLeftPaisa: openingLeft,
      bills,
      totalPaisa,
    });
  }
  return result;
}

export async function getAging(asOf: Date = new Date()): Promise<CustomerAging[]> {
  const owing = await getOutstandingBills(asOf);
  const result: CustomerAging[] = owing.map((c) => {
    const buckets: AgingBuckets = { current: 0, d30: 0, d60: 0, d90: 0, total: 0 };
    let oldestDays: number | null = null;
    if (c.openingLeftPaisa > 0) {
      buckets.d90 += c.openingLeftPaisa;
      oldestDays = 999;
    }
    for (const b of c.bills) {
      buckets[bucketFor(b.days)] += b.balancePaisa;
      if (oldestDays === null || b.days > oldestDays) oldestDays = b.days;
    }
    buckets.total = buckets.current + buckets.d30 + buckets.d60 + buckets.d90;
    return {
      customerId: c.customerId,
      name: c.name,
      phone: c.phone,
      creditLimitPaisa: c.creditLimitPaisa,
      overLimit: c.creditLimitPaisa > 0 && buckets.total > c.creditLimitPaisa,
      oldestDays,
      ...buckets,
    };
  });
  return result.sort((a, b) => b.total - a.total);
}
