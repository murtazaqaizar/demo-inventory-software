// Money questions about website orders: what is still to come in, and how much of
// the shop's sales are online.
import { prisma } from "@/lib/prisma";
import { docTotal, getLaterPaidByInvoice, sumPaid } from "@/lib/receivables";
import { num } from "@/lib/sql";
import { PAID_BEFORE } from "./tally";

export type CashToCome = { ref: string; status: string; payment: string; placedAt: Date; bill: { id: string; number: number }; customer: string; owingPaisa: number };

/** Cash orders whose bill is not fully paid: the courier or rider still has the money. */
export async function cashToCome(): Promise<CashToCome[]> {
  const bills = await prisma.invoice.findMany({
    where: { status: "ACTIVE", websiteRef: { not: null } },
    select: {
      id: true,
      number: true,
      websiteRef: true,
      customerId: true,
      discountPaisa: true,
      customer: { select: { name: true } },
      items: { select: { qtyMilli: true, ratePaisa: true, isSample: true } },
      payments: { select: { amountPaisa: true, cheque: { select: { status: true } } } },
    },
  });
  const [orders, later] = await Promise.all([
    prisma.websiteOrder.findMany({ where: { ref: { in: bills.map((b) => b.websiteRef!) }, payment: { notIn: PAID_BEFORE }, status: { not: "CANCELLED" } }, select: { ref: true, status: true, payment: true, placedAt: true } }),
    getLaterPaidByInvoice(bills.map((b) => b.customerId)),
  ]);
  const byRef = new Map(orders.map((o) => [o.ref, o]));
  return bills
    .flatMap((b) => {
      const o = byRef.get(b.websiteRef!);
      const owingPaisa = docTotal(b) - sumPaid(b.payments) - (later.get(b.id) ?? 0);
      return o && owingPaisa > 0 ? [{ ...o, bill: { id: b.id, number: b.number }, customer: b.customer.name, owingPaisa }] : [];
    })
    .sort((a, b) => a.placedAt.getTime() - b.placedAt.getTime());
}

/** Bills and sales by where they came from, before returns. */
export async function onlineAndCounter(from: Date, to: Date): Promise<{ online: { bills: number; paisa: number }; counter: { bills: number; paisa: number } }> {
  const rows = await prisma.$queryRaw<{ online: boolean; bills: unknown; paisa: unknown }[]>`
    SELECT i."websiteRef" IS NOT NULL AS "online", COUNT(*) AS "bills", SUM(COALESCE(t."lines", 0) - i."discountPaisa") AS "paisa"
    FROM "Invoice" i
    LEFT JOIN (
      SELECT it."invoiceId", SUM(CASE WHEN it."isSample" THEN 0 ELSE ROUND(it."qtyMilli"::numeric * it."ratePaisa" / 1000) END) AS "lines"
      FROM "InvoiceItem" it GROUP BY it."invoiceId"
    ) t ON t."invoiceId" = i."id"
    WHERE i."status" = 'ACTIVE' AND i."date" >= ${from.toISOString()}::timestamptz AT TIME ZONE 'UTC' AND i."date" <= ${to.toISOString()}::timestamptz AT TIME ZONE 'UTC'
    GROUP BY 1`;
  const of = (online: boolean) => {
    const r = rows.find((x) => x.online === online);
    return { bills: num(r?.bills), paisa: num(r?.paisa) };
  };
  return { online: of(true), counter: of(false) };
}
