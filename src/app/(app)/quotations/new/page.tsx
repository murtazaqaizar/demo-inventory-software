import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { toPickerProducts } from "@/lib/picker";
import { PRODUCT_INCLUDE, listUnits } from "@/lib/products";
import { todayInputValue } from "@/lib/dates";
import { PageHeader } from "@/components/ui";
import { can } from "@/lib/permissions";
import { orderSeed } from "@/lib/website/bill-seed";
import { loadMatches, loadTallied } from "@/lib/website/orders";
import { pkPhone } from "@/lib/website/tally";
import { BillingBuilder, type BillSeed } from "../../billing/new/billing-builder";

export default async function NewQuotationPage({ searchParams }: { searchParams: Promise<{ order?: string }> }) {
  const user = await requirePage("quotations");
  const { order: ref } = await searchParams;

  const [products, customers] = await Promise.all([
    prisma.product.findMany({ where: { active: true }, include: PRODUCT_INCLUDE, orderBy: { code: "asc" } }),
    prisma.customer.findMany({ where: { active: true }, orderBy: [{ isCashCustomer: "desc" }, { name: "asc" }] }),
  ]);

  // Started from a website order: the same items and prices, for the customer with that phone.
  const [row] = ref && can(user.access, "onlineOrders") ? await loadTallied({ ref: ref.toUpperCase() }) : [];
  const today = todayInputValue();
  let seed: BillSeed | undefined;
  if (row) {
    const phone = pkPhone(row.order.customerPhone);
    const customer = phone ? customers.find((c) => !c.isCashCustomer && c.phone && pkPhone(c.phone) === phone) : undefined;
    seed = orderSeed(row.order, [], await loadMatches(row.order.items.map((i) => i.code)), products, customer?.id ?? customers.find((c) => c.isCashCustomer)?.id ?? "", today);
  }

  return (
    <div>
      <PageHeader
        title={row ? `Quotation for website order ${row.order.ref}` : "New quotation"}
        description="Price offer for a customer. Nothing leaves stock and nothing goes on their account until it is accepted and made into a bill."
      />
      <BillingBuilder
        mode="quote"
        products={await toPickerProducts(products)}
        customers={customers.map((c) => ({ id: c.id, name: c.name, isCash: c.isCashCustomer }))}
        units={await listUnits()}
        today={today}
        seed={seed}
      />
    </div>
  );
}
