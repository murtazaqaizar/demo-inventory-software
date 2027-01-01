// Loading website orders together with the bills made for them.
import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma/client";
import { getStockAtLocation, getStockMap } from "@/lib/stock";
import { lineAmount } from "@/lib/qty";
import { productLabel } from "@/lib/product-label";
import { num } from "@/lib/sql";
import { billedByGroup, tallyOrder, type Matched, type OrderItem, type Slip, type Tally, type TallyBill } from "./tally";
import { getConnection } from "./connection";

const BILL_SELECT = {
  id: true,
  number: true,
  status: true,
  date: true,
  createdAt: true,
  voidReason: true,
  websiteRef: true,
  discountPaisa: true,
  customer: { select: { id: true, name: true, phone: true, isCashCustomer: true } },
  items: { select: { productId: true, description: true, qtyMilli: true, ratePaisa: true, isSample: true } },
  payments: { select: { method: true, amountPaisa: true } },
  creditNotes: { select: { items: { select: { qtyMilli: true, ratePaisa: true } } } },
} satisfies Prisma.InvoiceSelect;

type BillRow = Prisma.InvoiceGetPayload<{ select: typeof BILL_SELECT }>;
export type LinkedBill = TallyBill & { id: string; date: Date; voidReason: string | null; customerId: string; customerName: string };

const toBill = (b: BillRow): LinkedBill => ({
  id: b.id,
  number: b.number,
  status: b.status,
  date: b.date,
  voidReason: b.voidReason,
  customerId: b.customer.id,
  customerName: b.customer.name,
  customerPhone: b.customer.phone,
  isCashCustomer: b.customer.isCashCustomer,
  discountPaisa: b.discountPaisa,
  items: b.items,
  paidBy: b.payments.map((p) => p.method),
  returnedPaisa: b.creditNotes.reduce((s, c) => s + c.items.reduce((t, i) => t + lineAmount(i.qtyMilli, i.ratePaisa), 0), 0),
});

type OrderRow = Prisma.WebsiteOrderGetPayload<object>;
export type OnlineOrder = Omit<OrderRow, "items" | "slips"> & { items: OrderItem[]; slips: Slip[] };
export type TalliedOrder = { order: OnlineOrder; bills: LinkedBill[]; tally: Tally };

/** Stock the website may sell: one location, or all of them (Connection settings). */
export async function websiteStock(productIds: string[], locationId: string | null): Promise<Map<string, number>> {
  if (!productIds.length) return new Map();
  return locationId ? (await getStockAtLocation(locationId, productIds)).byProduct : getStockMap(productIds);
}

/** Website code → our product and its stock, for the codes given. */
export async function loadMatches(codes: string[]): Promise<Map<string, Matched>> {
  const rows = await prisma.websiteProduct.findMany({
    where: { code: { in: [...new Set(codes)] }, productId: { not: null } },
    select: {
      code: true,
      productId: true,
      product: { select: { name: true, size: true, variant: true, model: true, brand: { select: { name: true } }, colors: { select: { color: { select: { name: true } } } } } },
    },
  });
  const stock = await websiteStock([...new Set(rows.map((r) => r.productId!))], (await getConnection())?.stockLocationId ?? null);
  return new Map(
    rows.map((r) => {
      const labels = r.product ? [null, ...r.product.colors.map((c) => c.color.name)].map((color) => productLabel(r.product!, color)) : [];
      return [r.code, { productId: r.productId!, stockMilli: stock.get(r.productId!) ?? 0, labels }];
    })
  );
}

export async function loadTallied(where: Prisma.WebsiteOrderWhereInput): Promise<TalliedOrder[]> {
  const rows = await prisma.websiteOrder.findMany({ where, orderBy: { placedAt: "desc" } });
  const orders = rows as unknown as OnlineOrder[]; // items and slips were checked when saved
  const [bills, matches] = await Promise.all([
    prisma.invoice.findMany({ where: { websiteRef: { in: orders.map((o) => o.ref) } }, select: BILL_SELECT, orderBy: { number: "asc" } }),
    loadMatches(orders.flatMap((o) => o.items.map((i) => i.code))),
  ]);
  const byRef = Map.groupBy(bills, (b) => b.websiteRef!);
  return orders.map((order) => {
    const mine = (byRef.get(order.ref) ?? []).map(toBill);
    return { order, bills: mine, tally: tallyOrder(order, mine, matches) };
  });
}

/** Orders before the start date were dealt with before this page existed. */
export async function sinceStart(): Promise<Prisma.WebsiteOrderWhereInput> {
  const start = (await getConnection())?.startDate;
  return start ? { placedAt: { gte: start } } : {};
}

const NOT_ENTERED = Prisma.sql`
  o."status" <> 'CANCELLED' AND o."closedAt" IS NULL
  AND o."placedAt" >= COALESCE((SELECT c."startDate" FROM "WebsiteConnection" c WHERE c."id" = 'default'), '-infinity'::timestamp)
  AND NOT EXISTS (SELECT 1 FROM "Invoice" i WHERE i."websiteRef" = o."ref" AND i."status" <> 'VOIDED')`;

export async function countNotEntered(): Promise<number> {
  const [r] = await prisma.$queryRaw<{ n: bigint | number }[]>`SELECT COUNT(*) AS n FROM "WebsiteOrder" o WHERE ${NOT_ENTERED}`;
  return num(r.n);
}

/** Changes whenever a website order is added or changed, so an open page knows it is old. */
export async function ordersVersion(): Promise<string> {
  const a = await prisma.websiteOrder.aggregate({ _count: true, _max: { websiteUpdatedAt: true } });
  return `${a._count}-${a._max.websiteUpdatedAt?.getTime() ?? 0}`;
}

export async function notEnteredRefs(): Promise<string[]> {
  return (await prisma.$queryRaw<{ ref: string }[]>`SELECT o."ref" FROM "WebsiteOrder" o WHERE ${NOT_ENTERED}`).map((r) => r.ref);
}

/** What website orders will still take from our stock, by product (thousandths): what is ordered and not billed yet. */
export async function waitingByProduct(): Promise<Map<string, number>> {
  const rows = await loadTallied({
    AND: [
      await sinceStart(),
      { status: { not: "CANCELLED" }, closedAt: null },
      { OR: [{ ref: { in: await notEnteredRefs() } }, { status: { in: ["PENDING", "CONFIRMED", "READY", "DISPATCHED"] } }] },
    ],
  });
  const matches = await loadMatches(rows.flatMap((r) => r.order.items.map((i) => i.code)));
  const out = new Map<string, number>();
  for (const { order, bills, tally } of rows) {
    if (tally.accepted) continue; // the owner said the bill is right as it is
    for (const g of billedByGroup(order.items, bills, matches).groups) {
      const left = g.orderedMilli - g.billedMilli;
      if (g.productId && left > 0) out.set(g.productId, (out.get(g.productId) ?? 0) + left);
    }
  }
  return out;
}

/** Bills with no website number, from around the time of an order. */
export async function unlinkedBillsNear(placedAt: Date): Promise<LinkedBill[]> {
  const day = 86_400_000;
  const rows = await prisma.invoice.findMany({
    where: { websiteRef: null, status: { not: "VOIDED" }, date: { gte: new Date(placedAt.getTime() - 2 * day), lte: new Date(placedAt.getTime() + 21 * day) } },
    select: BILL_SELECT,
    orderBy: { date: "desc" },
    take: 1000,
  });
  return rows.map(toBill);
}

/** Live bills whose website order number is not an order we know. */
export const billsWithUnknownRef = () =>
  prisma.$queryRaw<{ id: string; number: number; websiteRef: string; customer: string; date: Date }[]>`
    SELECT i."id", i."number", i."websiteRef", c."name" AS "customer", i."date"
    FROM "Invoice" i JOIN "Customer" c ON c."id" = i."customerId"
    WHERE i."websiteRef" IS NOT NULL AND i."status" <> 'VOIDED'
      AND NOT EXISTS (SELECT 1 FROM "WebsiteOrder" o WHERE o."ref" = i."websiteRef")
    ORDER BY i."date" DESC LIMIT 100`;
