import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { PageHeader } from "@/components/ui";
import { CustomerEditForm } from "./edit-form";

export default async function EditCustomerPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const user = await requirePage("customerEdit");
  const { id } = await params;

  const customer = await prisma.customer.findUnique({ where: { id } });
  if (!customer || customer.isCashCustomer) notFound();

  return (
    <div>
      <PageHeader title={`Edit ${customer.name}`} description="Change this customer's details." />
      <CustomerEditForm
        canSeeMoney={user.role === "OWNER"}
        initial={{
          id: customer.id,
          name: customer.name,
          phone: customer.phone,
          openingBalanceRs: customer.openingBalancePaisa / 100,
          creditLimitRs: customer.creditLimitPaisa / 100,
        }}
      />

    </div>
  );
}
