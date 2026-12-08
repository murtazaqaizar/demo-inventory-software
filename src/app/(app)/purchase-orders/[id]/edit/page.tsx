import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { PRODUCT_INCLUDE, listUnits } from "@/lib/products";
import { toPickerProducts } from "@/lib/picker";
import { can } from "@/lib/permissions";
import { poLabel, purchaseOrderSeed } from "@/lib/purchase-orders";
import { PageHeader } from "@/components/ui";
import { PurchaseOrderForm } from "../../po-form";

export default async function EditPurchaseOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePage("purchaseOrders");
  const { id } = await params;
  const po = await prisma.purchaseOrder.findUnique({ where: { id }, include: { items: { orderBy: { position: "asc" } } } });
  if (!po) notFound();
  // Products / supplier already on this order stay listed even if later hidden.
  const keepProducts = po.items.map((it) => it.productId).filter((x): x is string => Boolean(x));
  const [units, products, suppliers] = await Promise.all([
    listUnits(),
    prisma.product.findMany({
      where: { OR: [{ active: true }, { id: { in: keepProducts } }] },
      include: PRODUCT_INCLUDE,
      orderBy: { code: "asc" },
    }),
    prisma.supplier.findMany({
      where: po.supplierId ? { OR: [{ active: true }, { id: po.supplierId }] } : { active: true },
      orderBy: { name: "asc" },
      select: { id: true, name: true, phone: true },
    }),
  ]);
  // Only an open order can change; received/cancelled ones are reopened first.
  if (po.status !== "OPEN") redirect(`/purchase-orders/${po.id}/print`);

  return (
    <div>
      <PageHeader title={`Edit ${poLabel(po.number)}`} description="Change the party or the items. Stock and accounts change only when you receive it into stock." />
      <PurchaseOrderForm
        id={po.id}
        units={units.map((u) => u.short)}
        suppliers={suppliers}
        products={await toPickerProducts(products, { withCost: can(user.access, "costs") })}
        seed={purchaseOrderSeed(po)}
      />
    </div>
  );
}
