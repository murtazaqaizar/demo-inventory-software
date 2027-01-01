import { Prisma } from "@/generated/prisma/client";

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
