import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { toPickerProducts } from "@/lib/picker";
import { PRODUCT_INCLUDE, listLocations } from "@/lib/products";
import { getAccountOptions } from "@/lib/money-accounts";
import { formatPKR } from "@/lib/money";
import { formatQtyUnit, fromMilli } from "@/lib/qty";
import { poLabel } from "@/lib/purchase-orders";
import { Badge, Button, PageHeader, Panel } from "@/components/ui";
import { PurchaseBuilder } from "../../../purchases/new/purchase-builder";

// Receiving a purchase order (client request 2026-12-08): the purchase form,
// filled from the order. Saving makes a real purchase — stock in, and paid from
// cash/bank or posted to the supplier — and marks the order received.
// Needs Purchases + Add purchases, because it shows costs and moves money.
export default async function ReceivePurchaseOrderPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePage("purchaseAdd");
  const { id } = await params;

  const po = await prisma.purchaseOrder.findUnique({
    where: { id },
    include: { items: { orderBy: { position: "asc" } } },
  });
  if (!po) notFound();
  if (po.status !== "OPEN") redirect(`/purchase-orders/${po.id}/print`);

  const keepProducts = po.items.map((it) => it.productId).filter((x): x is string => Boolean(x));
  const [products, suppliers, locations] = await Promise.all([
    prisma.product.findMany({
      where: { OR: [{ active: true }, { id: { in: keepProducts } }] },
      include: PRODUCT_INCLUDE,
      orderBy: { code: "asc" },
    }),
    prisma.supplier.findMany({
      where: po.supplierId ? { OR: [{ active: true }, { id: po.supplierId }] } : { active: true },
      orderBy: { name: "asc" },
    }),
    listLocations(),
  ]);

  const label = poLabel(po.number);
  const unmatched = po.items.filter((it) => !it.productId).length;

  return (
    <div>
      <PageHeader
        title={`Receive ${label} into stock`}
        description="Check the quantities and costs that actually arrived, choose how it was paid, and save. The stock goes up and the money is recorded."
        action={
          <Link href={`/purchase-orders/${po.id}/print`}>
            <Button variant="secondary">← Back to {label}</Button>
          </Link>
        }
      />

      <Panel pad className="mb-6">
        <h2 className="font-semibold text-ink">
          {label} · {po.vendorName}
        </h2>
        {!po.supplierId && (
          <p className="mt-1 text-[13px] text-warn">
            This order has no supplier from the list. Pick one below to receive it on credit.
          </p>
        )}
        <ul className="mt-3 space-y-1 text-[15px]">
          {po.items.map((it) => (
            <li key={it.id} className="flex flex-wrap items-baseline justify-between gap-2">
              <span>
                {it.description} <span className="text-ink-muted">· {formatQtyUnit(it.qtyMilli, { short: it.unit, name: it.unit, decimals: true })} @ {formatPKR(it.ratePaisa)}</span>
              </span>
              {it.productId ? <Badge tone="green">Stock item</Badge> : <Badge tone="amber">Pick the product below</Badge>}
            </li>
          ))}
        </ul>
        {unmatched > 0 && (
          <p className="mt-3 text-[13px] text-ink-muted">
            {unmatched === 1 ? "1 line was" : `${unmatched} lines were`} typed by hand. Each line below is in order: pick the product for the empty ones. Quantities are in the product&apos;s own unit.
          </p>
        )}
      </Panel>

      <PurchaseBuilder
        products={await toPickerProducts(products, { withCost: true })}
        suppliers={suppliers.map((s) => ({ id: s.id, name: s.name }))}
        locations={locations}
        accounts={await getAccountOptions()}
        purchaseOrder={{ id: po.id, label }}
        initial={{
          id: "",
          supplierId: po.supplierId ?? "",
          isImport: false,
          paidBy: "CASH",
          freightRs: "0",
          dutyRs: "0",
          clearingRs: "0",
          transportRs: "0",
          notes: `From ${label}`,
          lines: po.items.map((it) => ({
            productId: it.productId ?? "",
            colorId: it.colorId ?? "",
            qty: String(fromMilli(it.qtyMilli)),
            unitCostRs: String(it.ratePaisa / 100),
          })),
        }}
      />
    </div>
  );
}
