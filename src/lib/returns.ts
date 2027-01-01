import { Prisma } from "@/generated/prisma/client";
import { formatQtyUnit } from "@/lib/qty";

type Tx = Prisma.TransactionClient;

// Why a return cannot be recorded against `invoiceId`, or null when it can.
//
// A return linked to a voided bill would credit the customer and restock goods
// that were never charged (the void already put the whole bill back), and one
// linked to another customer's bill would credit the wrong account. A return
// with no bill is fine — it is credited against the customer's balance.
export async function returnBillError(tx: Tx, customerId: string, invoiceId?: string | null): Promise<string | null> {
  if (!invoiceId) return null;
  const bill = await tx.invoice.findUnique({ where: { id: invoiceId }, select: { number: true, status: true, customerId: true } });
  if (!bill) return "Bill not found.";
  if (bill.customerId !== customerId) return `Bill #${bill.number} belongs to a different customer.`;
  if (bill.status === "VOIDED") return `Bill #${bill.number} is voided — its goods are already back in stock and its charge removed.`;
  return null;
}

/**
 * What returned goods cost when they were sold, so a return takes back the same
 * cost of goods the sale booked. Today's cost would be wrong whenever a purchase
 * moved the average in between.
 *
 * Read from the bill the return is against; for goods not on it (or a return
 * with no bill) from this customer's latest bill with the same goods. Custom
 * items are matched by name. Nothing found = not in the map, and the caller
 * falls back to today's cost.
 */
export async function soldCosts(
  tx: Tx,
  customerId: string,
  invoiceId: string | null | undefined,
  items: { productIds: string[]; descriptions: string[] }
): Promise<{ byProduct: Map<string, number>; byDescription: Map<string, number> }> {
  const names = [...new Set(items.descriptions.map(itemKey))];
  const productIds = [...new Set(items.productIds)];
  const [products, customs] = await Promise.all([
    productIds.length
      ? tx.$queryRaw<{ key: string; cost: number }[]>`
          SELECT DISTINCT ON (it."productId") it."productId" AS "key", it."unitCostPaisa" AS "cost"
          FROM "InvoiceItem" it
          JOIN "Invoice" i ON i."id" = it."invoiceId"
          WHERE i."customerId" = ${customerId} AND i."status" = 'ACTIVE' AND it."isSample" = false
            AND it."unitCostPaisa" > 0 AND it."productId" IN (${Prisma.join(productIds)})
          ORDER BY it."productId", (i."id" = ${invoiceId ?? ""}) DESC, i."date" DESC, i."number" DESC, it."id"
        `
      : [],
    names.length
      ? tx.$queryRaw<{ key: string; cost: number }[]>`
          SELECT DISTINCT ON (LOWER(TRIM(it."description"))) LOWER(TRIM(it."description")) AS "key", it."unitCostPaisa" AS "cost"
          FROM "InvoiceItem" it
          JOIN "Invoice" i ON i."id" = it."invoiceId"
          WHERE i."customerId" = ${customerId} AND i."status" = 'ACTIVE' AND it."isSample" = false
            AND it."productId" IS NULL AND LOWER(TRIM(it."description")) IN (${Prisma.join(names)})
          ORDER BY LOWER(TRIM(it."description")), (i."id" = ${invoiceId ?? ""}) DESC, i."date" DESC, i."number" DESC, it."id"
        `
      : [],
  ]);
  return {
    byProduct: new Map(products.map((r) => [r.key, r.cost])),
    byDescription: new Map(customs.map((r) => [r.key, r.cost])),
  };
}

/** How a custom item's name is matched to the one on the bill. */
export const itemKey = (description: string) => description.trim().toLowerCase();

// Waits for anyone else saving a return or a void for this customer, so two of
// them can't both pass the checks below. Lock the bill first when there is one.
export async function lockCustomer(tx: Tx, customerId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${customerId} FOR NO KEY UPDATE`;
}

// Thousandths of each product this customer took on bills that still stand, and
// has brought back. With a bill, only that bill and the returns against it.
async function soldAndReturned(tx: Tx, customerId: string, productIds: string[], invoiceId?: string | null) {
  const [sold, back] = await Promise.all([
    tx.invoiceItem.groupBy({
      by: ["productId"],
      where: { productId: { in: productIds }, invoice: { customerId, status: { not: "VOIDED" }, ...(invoiceId ? { id: invoiceId } : {}) } },
      _sum: { qtyMilli: true },
    }),
    tx.creditNoteItem.groupBy({
      by: ["productId"],
      where: { productId: { in: productIds }, creditNote: { customerId, ...(invoiceId ? { invoiceId } : {}) } },
      _sum: { qtyMilli: true },
    }),
  ]);
  return {
    sold: new Map(sold.map((r) => [r.productId, r._sum.qtyMilli ?? 0])),
    back: new Map(back.map((r) => [r.productId, r._sum.qtyMilli ?? 0])),
  };
}

type ReturnLine = { productId: string | null; description: string | null; name: string; unit: string; qtyMilli: number };

// Is more coming back than was sold?
//
// Against a bill that is certain, so it is refused (`error`). Without a bill the
// goods may have been bought before this system was in use, so it is a question
// for the user (`warning`) and not a refusal. Custom items are checked by name,
// and only against a bill that has one of that name.
export async function returnQtyProblem(
  tx: Tx,
  customerId: string,
  invoiceId: string | null | undefined,
  lines: ReturnLine[]
): Promise<{ error?: string; warning?: string } | null> {
  const wanted = new Map<string, { name: string; unit: string; qty: number; productId: string | null }>();
  for (const l of lines) {
    const key = l.productId ?? `custom:${itemKey(l.description ?? "")}`;
    const w = wanted.get(key) ?? { name: l.name, unit: l.unit, qty: 0, productId: l.productId };
    w.qty += l.qtyMilli;
    wanted.set(key, w);
  }
  const productIds = [...wanted.values()].flatMap((w) => (w.productId ? [w.productId] : []));
  const { sold, back } = await soldAndReturned(tx, customerId, productIds, invoiceId);

  const over: string[] = [];
  for (const [key, w] of wanted) {
    let had: number;
    let returned: number;
    if (w.productId) {
      had = sold.get(w.productId) ?? 0;
      returned = back.get(w.productId) ?? 0;
    } else {
      if (!invoiceId) continue;
      const [onBill, onReturns] = await Promise.all([
        tx.invoiceItem.findMany({ where: { invoiceId, productId: null }, select: { description: true, qtyMilli: true } }),
        tx.creditNoteItem.findMany({ where: { productId: null, creditNote: { invoiceId } }, select: { description: true, qtyMilli: true } }),
      ]);
      const same = (r: { description: string | null }) => `custom:${itemKey(r.description ?? "")}` === key;
      if (!onBill.some(same)) continue;
      had = onBill.filter(same).reduce((s, r) => s + r.qtyMilli, 0);
      returned = onReturns.filter(same).reduce((s, r) => s + r.qtyMilli, 0);
    }
    if (returned + w.qty <= had) continue;
    over.push(
      `${w.name}: ${formatQtyUnit(had, w.unit)} sold${returned ? `, ${formatQtyUnit(returned, w.unit)} already returned` : ""}, ${formatQtyUnit(w.qty, w.unit)} coming back now.`
    );
  }
  if (over.length === 0) return null;
  return invoiceId
    ? { error: `More is coming back than this bill sold. ${over.join(" ")}` }
    : { warning: `More is coming back than this customer's bills show. ${over.join(" ")} Save it only if the goods were bought before this software was in use.` };
}

// Why a bill cannot be voided because of returns, or null when it can.
//
// A return already put goods back and credited (or refunded) the customer.
// Voiding restocks the WHOLE bill and drops the whole charge, so those goods and
// that credit would count twice. A return saved without a bill counts too when it
// came after this bill and the customer's other bills don't cover it.
export async function returnsBlockingVoid(tx: Tx, bill: { id: string; customerId: string; createdAt: Date }): Promise<string | null> {
  const linked = await tx.creditNote.findMany({ where: { invoiceId: bill.id }, select: { number: true }, orderBy: { number: "asc" } });
  if (linked.length > 0) {
    return `This bill has return ${linked.map((r) => `#${r.number}`).join(", ")} against it. Voiding it would put those goods back into stock and credit the customer twice. Edit the bill instead, or record a return for the rest of the goods.`;
  }

  const items = await tx.invoiceItem.groupBy({
    by: ["productId"],
    where: { invoiceId: bill.id, productId: { not: null } },
    _sum: { qtyMilli: true },
  });
  const productIds = items.flatMap((i) => (i.productId ? [i.productId] : []));
  if (productIds.length === 0) return null;
  const loose = await tx.creditNoteItem.findMany({
    where: { productId: { in: productIds }, creditNote: { customerId: bill.customerId, invoiceId: null, createdAt: { gt: bill.createdAt } } },
    select: { productId: true, creditNote: { select: { number: true } } },
  });
  if (loose.length === 0) return null;
  const { sold, back } = await soldAndReturned(tx, bill.customerId, productIds);
  const short = (left: number) => Math.max(0, -left);
  const doubled = new Set<string>();
  for (const i of items) {
    const left = (sold.get(i.productId) ?? 0) - (back.get(i.productId) ?? 0);
    if (short(left - (i._sum.qtyMilli ?? 0)) > short(left)) doubled.add(i.productId!);
  }
  const numbers = [...new Set(loose.filter((l) => doubled.has(l.productId!)).map((l) => l.creditNote.number))].sort((a, b) => a - b);
  if (numbers.length === 0) return null;
  return `Goods on this bill already came back on return ${numbers.map((n) => `#${n}`).join(", ")}. Voiding it would put them back into stock and credit the customer twice. Edit the bill instead, or record a return for the rest of the goods.`;
}
