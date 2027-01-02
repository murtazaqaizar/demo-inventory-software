// The pick lists of the bill form, for the pages that open it filled in from a
// saved bill or quotation (edit, re-issue, make a bill from a quotation).
import { prisma } from "@/lib/prisma";
import { toPickerProducts } from "@/lib/picker";
import { PRODUCT_INCLUDE } from "@/lib/products";
import { locationChoice } from "@/lib/stock";
import { getAccountOptions } from "@/lib/money-accounts";

type SavedDocument = {
  customerId: string;
  items: { productId: string | null; costPaidFromId?: string | null }[];
  payments?: { accountId: string | null }[]; // a quotation's name no account
};

/**
 * Everything in use, plus whatever this document already has on it even if it was
 * hidden since (marked "(hidden)"). Left out, the form would show another customer
 * or an empty line in its place, and saving would write that.
 */
export async function billFormLists(doc: SavedDocument) {
  const productIds = doc.items.flatMap((i) => (i.productId ? [i.productId] : []));
  const [products, customers, accounts] = await Promise.all([
    prisma.product.findMany({
      where: { OR: [{ active: true }, { id: { in: productIds } }] },
      include: PRODUCT_INCLUDE,
      orderBy: { code: "asc" },
    }),
    prisma.customer.findMany({
      where: { OR: [{ active: true }, { id: doc.customerId }] },
      orderBy: [{ isCashCustomer: "desc" }, { name: "asc" }],
      select: { id: true, name: true, isCashCustomer: true, active: true },
    }),
    getAccountOptions([...(doc.payments ?? []).map((p) => p.accountId), ...doc.items.map((i) => i.costPaidFromId)]),
  ]);
  return {
    products: await toPickerProducts(products),
    customers: customers.map((c) => ({ id: c.id, name: c.active ? c.name : `${c.name} (hidden)`, isCash: c.isCashCustomer })),
    accounts,
    ...(await locationChoice(products.map((p) => p.id))),
  };
}
