import { Prisma } from "@/generated/prisma/client";

/**
 * Hold these products until the transaction ends, so two people saving at the same
 * moment take turns: the second one's stock check then sees what the first took.
 * Call it FIRST in the transaction, then check stock, then write.
 *
 * Always locked in id order, or two documents sharing two products could each wait
 * for the other. NO KEY UPDATE, not plain UPDATE, so a row that only points at the
 * product (a quotation line, say) is not made to wait.
 */
export async function lockProducts(tx: Prisma.TransactionClient, productIds: (string | null | undefined)[]) {
  const ids = [...new Set(productIds.filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return;
  await tx.$queryRaw`SELECT "id" FROM "Product" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR NO KEY UPDATE`;
}
