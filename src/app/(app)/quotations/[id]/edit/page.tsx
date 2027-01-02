import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { billFormLists } from "@/lib/bill-form";
import { listUnits } from "@/lib/products";
import { todayInputValue } from "@/lib/dates";
import { quotationSeed } from "@/lib/quotations";
import { PageHeader } from "@/components/ui";
import { BillingBuilder } from "../../../billing/new/billing-builder";

export default async function EditQuotationPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePage("quotations");
  const { id } = await params;

  const q = await prisma.quotation.findUnique({ where: { id }, include: { items: true, payments: true } });
  if (!q) notFound();
  // Only an open quotation can change; an accepted one already has its bill.
  if (q.status !== "OPEN") redirect("/quotations");

  return (
    <div>
      <PageHeader title={`Edit quotation Q-${q.number}`} description="Change prices, items or the customer. The quotation keeps its number." />
      <BillingBuilder
        mode="quote"
        {...await billFormLists({ customerId: q.customerId, items: q.items })}
        units={await listUnits()}
        today={todayInputValue()}
        seed={quotationSeed(q)}
        quote={{ quotationId: q.id, number: q.number }}
      />
    </div>
  );
}
