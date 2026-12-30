import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { PRODUCT_INCLUDE, listUnits } from "@/lib/products";
import { toPickerProducts } from "@/lib/picker";
import { can } from "@/lib/permissions";
import { todayInputValue } from "@/lib/dates";
import { PageHeader } from "@/components/ui";
import { PIECE, unitOf, type Unit } from "@/lib/qty";
import { colorsOf, type ColorRef } from "@/lib/variants";
import type { PoLineInput } from "@/lib/purchase-orders";
import { fetchInquiries } from "@/lib/website/client";
import { getConnection } from "@/lib/website/connection";
import { loadMatches } from "@/lib/website/orders";
import { PurchaseOrderForm } from "../po-form";

/** The items of a website inquiry as order lines. Empty when it is gone or the website can't be reached. */
async function askedLines(ref: string, products: { id: string; category: { unit: Unit } | null; colors: { color: ColorRef }[] }[]): Promise<PoLineInput[]> {
  const c = await getConnection();
  if (!c?.enabled || !c.url || !c.key) return [];
  const asked = (await fetchInquiries(c).catch(() => [])).find((q) => q.ref === ref);
  if (!asked) return [];
  const matches = await loadMatches(asked.items.map((i) => i.code).filter(Boolean));
  return asked.items.map((i) => {
    const p = products.find((x) => x.id === matches.get(i.code)?.productId);
    const colors = p ? colorsOf(p) : [];
    return { description: i.name.slice(0, 120), unit: (p ? unitOf(p) : PIECE).short, qty: i.qty, rateRs: "", productId: p?.id ?? "", colorId: colors.length === 1 ? colors[0].id : "" };
  });
}

export default async function NewPurchaseOrderPage({ searchParams }: { searchParams: Promise<{ inquiry?: string }> }) {
  const { inquiry } = await searchParams;
  const user = await requirePage("purchaseOrders");
  const [units, products, suppliers] = await Promise.all([
    listUnits(),
    prisma.product.findMany({ where: { active: true }, include: PRODUCT_INCLUDE, orderBy: { code: "asc" } }),
    prisma.supplier.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true, phone: true } }),
  ]);

  const lines = inquiry && can(user.access, "onlineOrders") ? await askedLines(inquiry, products) : [];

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
        seed={{ date: todayInputValue(), supplierId: "", vendorName: "", vendorContact: "", vendorPhone: "", vendorAddress: "", notes: lines.length ? `Asked for on the website: ${inquiry}` : "", lines }}
      />
    </div>
  );
}
