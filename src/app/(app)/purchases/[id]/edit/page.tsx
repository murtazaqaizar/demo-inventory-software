import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { toPickerProducts } from "@/lib/picker";
import { PRODUCT_INCLUDE, listLocations } from "@/lib/products";
import { getAccountOptions } from "@/lib/money-accounts";
import { fromMilli } from "@/lib/qty";
import { Button, Panel, PageHeader } from "@/components/ui";
import { PurchaseBuilder } from "../../new/purchase-builder";
import { VoidPurchase } from "../../void-purchase";
import { isToday } from "@/lib/dates";

export default async function EditPurchasePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const user = await requirePage("purchaseEdit");
  const { id } = await params;

  const purchase = await prisma.purchase.findUnique({
    where: { id },
    include: { items: true },
  });
  if (!purchase) notFound();
  // Editable only on the day it was entered and while active (accounting P1);
  // otherwise the purchase page offers Void.
  if (purchase.status === "VOIDED" || !isToday(purchase.createdAt)) redirect(`/purchases/${purchase.id}`);

  const [products, suppliers] = await Promise.all([
    // Products already on this purchase stay listed even if they were later
    // hidden, otherwise their line would render with nothing selected.
    prisma.product.findMany({
      where: { OR: [{ active: true }, { id: { in: purchase.items.map((it) => it.productId) } }] },
      include: PRODUCT_INCLUDE,
      orderBy: { code: "asc" },
    }),
    // The purchase's own supplier stays selectable even if it was later hidden.
    prisma.supplier.findMany({
      where: purchase.supplierId
        ? { OR: [{ active: true }, { id: purchase.supplierId }] }
        : { active: true },
      orderBy: { name: "asc" },
    }),
  ]);

  return (
    <div>
      <PageHeader
        title={`Edit purchase #${purchase.number}`}
        description="Saving re-does this purchase: stock, landed cost and the supplier payable are all corrected to match."
        action={
          <Link href={`/purchases/${purchase.id}`}>
            <Button variant="secondary">← Back to details</Button>
          </Link>
        }
      />
      <PurchaseBuilder
        products={await toPickerProducts(products, { withCost: true })}
        suppliers={suppliers.map((s) => ({ id: s.id, name: s.active ? s.name : `${s.name} (hidden)` }))}
        locations={await listLocations()}
        accounts={await getAccountOptions([purchase.paidFromAccountId])}
        initial={{
          id: purchase.id,
          // A purchase is received into one location; its lines all carry it.
          locationId: purchase.items[0]?.locationId,
          noStock: purchase.noStock,
          supplierId: purchase.supplierId ?? "",
          isImport: purchase.isImport,
          paidBy: purchase.onCredit ? "CREDIT" : (purchase.paidFrom ?? "NONE"),
          paidFromAccountId: purchase.paidFromAccountId,
          freightRs: String(purchase.freightPaisa / 100),
          dutyRs: String(purchase.dutyPaisa / 100),
          clearingRs: String(purchase.clearingPaisa / 100),
          transportRs: String(purchase.transportPaisa / 100),
          notes: purchase.notes ?? "",
          lines: purchase.items.map((it) => ({
            productId: it.productId,
            colorId: it.colorId ?? "",
            qty: String(fromMilli(it.qtyMilli)),
            unitCostRs: String(it.supplierUnitCostPaisa / 100),
          })),
        }}
      />

      {can(user.access, "purchaseVoid") && (
      <Panel className="mt-6 max-w-2xl border-bad/30 p-6">
        <h2 className="text-sm font-semibold text-bad">Danger zone</h2>
        <p className="mt-1 mb-3 text-sm text-ink-muted">
          Void this purchase. It stays on record marked VOIDED; the stock it brought in is taken back
          out and any supplier charge it raised is cancelled. Blocked if the goods have already been sold.
        </p>
        <VoidPurchase purchaseId={purchase.id} number={purchase.number} noStock={purchase.noStock} />
      </Panel>
      )}
    </div>
  );
}
