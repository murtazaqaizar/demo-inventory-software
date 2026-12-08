import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { PRODUCT_INCLUDE, listUnits } from "@/lib/products";
import { toPickerProducts } from "@/lib/picker";
import { can } from "@/lib/permissions";
import { todayInputValue } from "@/lib/dates";
import { PageHeader } from "@/components/ui";
import { PurchaseOrderForm } from "../po-form";

export default async function NewPurchaseOrderPage() {
  const user = await requirePage("purchaseOrders");
  const [units, products, suppliers] = await Promise.all([
    listUnits(),
    prisma.product.findMany({ where: { active: true }, include: PRODUCT_INCLUDE, orderBy: { code: "asc" } }),
    prisma.supplier.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true, phone: true } }),
  ]);

  return (
    <div>
      <PageHeader
        title="New purchase order"
        description="A slip for the vendor saying what you are buying from them. Stock and accounts change only when you receive it into stock."
      />
      <PurchaseOrderForm
        units={units.map((u) => u.short)}
        suppliers={suppliers}
        products={await toPickerProducts(products, { withCost: can(user.access, "costs") })}
        seed={{ date: todayInputValue(), supplierId: "", vendorName: "", vendorContact: "", vendorPhone: "", vendorAddress: "", notes: "", lines: [] }}
      />
    </div>
  );
}
