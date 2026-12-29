import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { toPickerProducts } from "@/lib/picker";
import { PRODUCT_INCLUDE, listUnits } from "@/lib/products";
import { todayInputValue } from "@/lib/dates";
import { locationChoice } from "@/lib/stock";
import { getAccountOptions } from "@/lib/money-accounts";
import { PageHeader } from "@/components/ui";
import { BillingBuilder } from "./billing-builder";

export default async function NewBillPage({
  searchParams,
}: {
  searchParams: Promise<{ old?: string }>;
}) {
  const user = await requirePage("billing");
  const canOldBill = can(user.access, "oldBills");
  const canMake = can(user.access, "billMake");
  // Old bills alone opens this form for an old bill only.
  if (!canMake && !canOldBill) redirect("/billing");
  const startOld = canOldBill && (!canMake || (await searchParams).old === "1");

  const [products, customers] = await Promise.all([
    prisma.product.findMany({ where: { active: true }, include: PRODUCT_INCLUDE, orderBy: { code: "asc" } }),
    prisma.customer.findMany({ where: { active: true }, orderBy: [{ isCashCustomer: "desc" }, { name: "asc" }] }),
  ]);

  return (
    <div>
      <PageHeader
        title={startOld ? "Old bill" : "New bill"}
        description={
          startOld
            ? "Type in a bill from before this system. It takes nothing out of stock."
            : "Search a product, set the negotiated rate, and record what the customer pays now — the rest goes on udhaar."
        }
      />
      <BillingBuilder
        products={await toPickerProducts(products)}
        customers={customers.map((c) => ({ id: c.id, name: c.name, isCash: c.isCashCustomer }))}
        units={await listUnits()}
        today={todayInputValue()}
        {...await locationChoice(products.map((p) => p.id))}
        canOldBill={canOldBill}
        startOld={startOld}
        isOwner={user.role === "OWNER"}
        accounts={await getAccountOptions()}
        canWebsite={can(user.access, "onlineTally")}
      />
    </div>
  );
}
