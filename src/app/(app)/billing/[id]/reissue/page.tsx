import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { toPickerProducts } from "@/lib/picker";
import { PRODUCT_INCLUDE, listUnits } from "@/lib/products";
import { fromMilli } from "@/lib/qty";
import { dateInputValue, todayInputValue } from "@/lib/dates";
import { locationChoice } from "@/lib/stock";
import { getAccountOptions } from "@/lib/money-accounts";
import { PageHeader } from "@/components/ui";
import { BillingBuilder } from "../../new/billing-builder";

// Re-issue: the way to correct a bill after the day it was made (accounting P1).
// The old bill is not changed — it is voided, and a new bill (new number) is made
// from it in the same step. The form starts filled in from the old bill.
export default async function ReissueBillPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePage("billing");
  if (!can(user.access, "billReissue")) redirect("/billing");
  const canOldBill = can(user.access, "oldBills");
  const { id } = await params;

  const invoice = await prisma.invoice.findUnique({ where: { id }, include: { items: true, payments: true } });
  if (!invoice) notFound();
  if (invoice.status === "VOIDED") redirect("/billing");
  // Changing an old bill needs the old-bills switch as well.
  if (invoice.isOld && !canOldBill) redirect(`/billing/${invoice.id}/print`);

  const [products, customers] = await Promise.all([
    prisma.product.findMany({ where: { active: true }, include: PRODUCT_INCLUDE, orderBy: { code: "asc" } }),
    prisma.customer.findMany({ where: { active: true }, orderBy: [{ isCashCustomer: "desc" }, { name: "asc" }] }),
  ]);

  return (
    <div>
      <PageHeader
        title={`Re-issue ${invoice.isOld ? "old bill" : "bill"} #${invoice.number}`}
        description={`Bill #${invoice.number} will be voided (kept on record, marked VOIDED) and replaced by a new bill with a new number. Stock and money from the old bill are reversed; the new bill's are recorded.`}
      />
      <BillingBuilder
        products={await toPickerProducts(products)}
        customers={customers.map((c) => ({ id: c.id, name: c.name, isCash: c.isCashCustomer }))}
        units={await listUnits()}
        today={todayInputValue()}
        {...await locationChoice(products.map((p) => p.id))}
        canOldBill={canOldBill}
        isOwner={user.role === "OWNER"}
        accounts={await getAccountOptions()}
        canWebsite={can(user.access, "onlineTally")}
        reissue={{ invoiceId: invoice.id, number: invoice.number }}
        seed={{
          customerId: invoice.customerId,
          date: dateInputValue(invoice.date),
          // A bill sells from one location; its stock lines all carry it.
          locationId: invoice.items.find((it) => it.productId)?.locationId,
          lines: invoice.items.map((it) => ({
            productId: it.productId,
            colorId: it.colorId,
            description: it.description,
            unit: it.unit,
            qty: fromMilli(it.qtyMilli),
            rateRs: it.ratePaisa / 100,
            // A stock line's cost is the owner's, and staff may open this page;
            // only a custom line's cost (typed on the bill) goes to the browser.
            costRs: it.productId ? 0 : it.unitCostPaisa / 100,
            costPaidFromId: it.costPaidFromId,
            isSample: it.isSample,
          })),
          payments: invoice.payments
            .filter((p) => !p.chequeId)
            .map((p) => ({ method: p.method as "CASH" | "CHEQUE" | "ONLINE", amountRs: p.amountPaisa / 100, accountId: p.accountId })),
          isOld: invoice.isOld,
          oldBillNo: invoice.oldBillNo ?? undefined,
          recordOnly: invoice.status === "RECORD",
          discountRs: invoice.discountPaisa / 100,
          websiteRef: invoice.websiteRef ?? undefined,
        }}
      />
    </div>
  );
}
