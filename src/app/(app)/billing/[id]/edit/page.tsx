import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { billFormLists } from "@/lib/bill-form";
import { listUnits } from "@/lib/products";
import { fromMilli } from "@/lib/qty";
import { dateInputValue, isToday, todayInputValue } from "@/lib/dates";
import { PageHeader } from "@/components/ui";
import { BillingBuilder } from "../../new/billing-builder";

export default async function EditBillPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const user = await requirePage("billing");
  if (!can(user.access, "billEdit")) redirect("/billing");
  const canOldBill = can(user.access, "oldBills");
  const { id } = await params;

  const invoice = await prisma.invoice.findUnique({
    where: { id },
    include: { items: true, payments: { include: { cheque: true } } },
  });
  if (!invoice) notFound();
  if (invoice.status === "VOIDED") redirect("/billing");
  // Changing an old bill needs the old-bills switch as well as Billing.
  if (invoice.isOld && !canOldBill) redirect(`/billing/${invoice.id}/print`);
  // Only on the day it was entered; after that a bill is corrected by re-issuing.
  if (!isToday(invoice.createdAt)) redirect(`/billing/${invoice.id}/reissue`);

  return (
    <div>
      <PageHeader
        title={`Edit ${invoice.isOld ? "old bill" : "bill"} #${invoice.number}`}
        description="Change the date, the items or the payment. Stock and the customer's balance are corrected automatically."
      />
      <BillingBuilder
        {...await billFormLists(invoice)}
        units={await listUnits()}
        today={todayInputValue()}
        canOldBill={canOldBill}
        isOwner={user.role === "OWNER"}
        canWebsite={can(user.access, "onlineTally")}
        edit={{
          invoiceId: invoice.id,
          number: invoice.number,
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
            // Cost goes to the browser only for custom lines (typed in by the
            // user). A stock line's cost is the owner's, and staff open this page.
            costRs: it.productId ? 0 : it.unitCostPaisa / 100,
            costPaidFromId: it.costPaidFromId,
            isSample: it.isSample,
          })),
          payments: invoice.payments.map((p) => ({
            method: p.method as "CASH" | "CHEQUE" | "ONLINE",
            amountRs: p.amountPaisa / 100,
            accountId: p.accountId,
            // Saving writes the cheque again, so its details must come along.
            chequeNumber: p.cheque?.number,
            chequeBank: p.cheque?.bank,
            chequeDate: p.cheque ? dateInputValue(p.cheque.chequeDate) : undefined,
          })),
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
