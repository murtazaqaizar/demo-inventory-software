import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { billFormLists } from "@/lib/bill-form";
import { listUnits } from "@/lib/products";
import { todayInputValue } from "@/lib/dates";
import { quotationSeed } from "@/lib/quotations";
import { PageHeader } from "@/components/ui";
import { BillingBuilder } from "../../../billing/new/billing-builder";

// Accepting a quotation: the normal bill form, filled from the quotation and
// dated today. Saving it is an ordinary bill — stock goes out, payments are
// taken, the rest goes on credit — and the quotation is marked accepted.
export default async function ConvertQuotationPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePage("billing");
  if (!can(user.access, "billMake")) redirect("/billing");
  const { id } = await params;

  const q = await prisma.quotation.findUnique({ where: { id }, include: { items: true, payments: true } });
  if (!q) notFound();
  if (q.status === "ACCEPTED" && q.invoiceId) redirect(`/billing/${q.invoiceId}/print`);
  if (q.status !== "OPEN") redirect("/quotations");

  const today = todayInputValue();

  return (
    <div>
      <PageHeader
        title={`Make bill from quotation Q-${q.number}`}
        description="Check the items and prices, enter what the customer pays now, and save. Stock goes out and the rest goes on credit, like any bill."
      />
      <BillingBuilder
        {...await billFormLists({ customerId: q.customerId, items: q.items })}
        units={await listUnits()}
        today={today}
        isOwner={user.role === "OWNER"}
        seed={quotationSeed(q, today)}
        fromQuote={{ quotationId: q.id, number: q.number }}
      />
    </div>
  );
}
