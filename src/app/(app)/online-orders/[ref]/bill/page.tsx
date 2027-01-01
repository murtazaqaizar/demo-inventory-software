import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { toPickerProducts } from "@/lib/picker";
import { PRODUCT_INCLUDE, listUnits } from "@/lib/products";
import { todayInputValue } from "@/lib/dates";
import { locationChoice } from "@/lib/stock";
import { getAccountOptions } from "@/lib/money-accounts";
import { PageHeader, Panel } from "@/components/ui";
import { loadMatches, loadTallied } from "@/lib/website/orders";
import { orderSeed } from "@/lib/website/bill-seed";
import { getConnection } from "@/lib/website/sync";
import { pkPhone } from "@/lib/website/tally";
import { BillingBuilder } from "../../../billing/new/billing-builder";
import { SimpleButton } from "../../order-forms";

// The bill form, filled in from a website order. Nothing is saved until staff check it
// and press save, and the saved bill carries the order's number.
export default async function BillFromOrderPage({ params }: { params: Promise<{ ref: string }> }) {
  const user = await requirePage("onlineOrders");
  const { ref } = await params;
  if (!can(user.access, "billing") || !can(user.access, "billMake") || !can(user.access, "onlineTally")) redirect(`/online-orders/${ref}`);
  const [row] = await loadTallied({ ref: decodeURIComponent(ref).toUpperCase() });
  if (!row) notFound();
  const { order, bills } = row;
  if (order.status === "CANCELLED" || order.closedAt) redirect(`/online-orders/${order.ref}`);

  const [products, customers, matches, connection] = await Promise.all([
    prisma.product.findMany({ where: { active: true }, include: PRODUCT_INCLUDE, orderBy: { code: "asc" } }),
    prisma.customer.findMany({ where: { active: true }, orderBy: [{ isCashCustomer: "desc" }, { name: "asc" }] }),
    loadMatches(order.items.map((i) => i.code)),
    getConnection(),
  ]);
  const customer = order.customerPhone ? customers.find((c) => !c.isCashCustomer && c.phone && pkPhone(c.phone) === pkPhone(order.customerPhone)) : undefined;
  const customerId = customer?.id ?? customers.find((c) => c.isCashCustomer)?.id ?? "";
  const today = todayInputValue();
  const seed = orderSeed(order, bills, matches, products, customerId, today);
  if (!seed.lines.length) redirect(`/online-orders/${order.ref}`);
  const custom = seed.lines.filter((l) => !l.productId && l.description !== "Delivery charge").length;

  return (
    <div>
      <PageHeader
        title={`Bill for website order ${order.ref}`}
        description="Filled in from the website order. Check the items, colors, prices and payment, then save. Stock goes out when you save."
      />
      {(!customer || custom > 0) && (
        <Panel pad className="mb-6">
          <div className="flex flex-col gap-3 text-[15px]">
            {!customer && !order.customerPhone && <p>The website hides customer details from this software, so the bill starts as a Cash Sale, which must be paid in full. If the money comes later, pick a customer.</p>}
            {!customer && order.customerPhone && (
              <div className="flex flex-wrap items-center gap-3">
                <span>
                  No customer here has the phone <span className="font-mono">{order.customerPhone}</span> ({order.customerName}), so the bill starts as a Cash Sale.
                  {order.payment !== "BANK" && " A Cash Sale must be paid in full, so add the customer if the cash comes later."}
                </span>
                {can(user.access, "customerEdit") && <SimpleButton kind="addCustomer" orderRef={order.ref} />}
              </div>
            )}
            {custom > 0 && (
              <p className="text-warn">
                {custom} item{custom > 1 ? "s are" : " is"} not matched to a product here, so {custom > 1 ? "they are custom lines that take" : "it is a custom line that takes"} nothing from stock. Pick the product instead if you
                have it.
              </p>
            )}
          </div>
        </Panel>
      )}
      <BillingBuilder
        key={customerId}
        products={await toPickerProducts(products)}
        customers={customers.map((c) => ({ id: c.id, name: c.name, isCash: c.isCashCustomer }))}
        units={await listUnits()}
        today={today}
        {...await locationChoice(products.map((p) => p.id))}
        seed={{ ...seed, locationId: connection?.stockLocationId ?? undefined }}
        isOwner={user.role === "OWNER"}
        accounts={await getAccountOptions()}
        canWebsite
        fromWebsite={{ ref: order.ref }}
      />
    </div>
  );
}
