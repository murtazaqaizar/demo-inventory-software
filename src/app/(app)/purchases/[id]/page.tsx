import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { PRODUCT_BRAND, PRODUCT_UNIT } from "@/lib/products";
import { productDetails } from "@/lib/product-label";
import { formatQtyTotals, formatQtyUnit, lineAmount, unitOf } from "@/lib/qty";
import { formatPKR } from "@/lib/money";
import { getCreditPurchases, getSupplierBalance } from "@/lib/suppliers";
import { Badge, Button, Panel, PageHeader } from "@/components/ui";
import { isToday } from "@/lib/dates";
import { VoidPurchase } from "../void-purchase";

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex justify-between gap-4 py-1">
      <span className="text-ink-muted">{label}</span>
      <span className={strong ? "font-semibold text-ink" : "font-medium text-ink"}>
        {value}
      </span>
    </div>
  );
}

export default async function PurchaseDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const user = await requirePage("purchases"); // money side: owner, or staff ticked for it
  const { id } = await params;

  const purchase = await prisma.purchase.findUnique({
    where: { id },
    include: {
      supplier: true,
      paidFromAccount: { select: { name: true } },
      items: { include: { product: { include: { ...PRODUCT_UNIT, ...PRODUCT_BRAND } }, color: { select: { name: true } } } },
      movements: true,
      moneyMoves: { include: { account: { select: { name: true } } } },
      purchaseOrder: { select: { id: true, number: true } },
    },
  });
  if (!purchase) notFound();
  const voided = purchase.status === "VOIDED";
  // Paid on the spot, and what came back into the account when it was voided.
  const paidOut = purchase.moneyMoves.filter((m) => m.type !== "VOID_REVERSAL").reduce((s, m) => s - m.amountPaisa, 0);
  const paidBack = purchase.moneyMoves.filter((m) => m.type === "VOID_REVERSAL").reduce((s, m) => s + m.amountPaisa, 0);

  // The payable this purchase raised, if it was on credit. Read from the ledger
  // rather than recomputed, so what's shown is what the supplier balance uses.
  const charge = await prisma.supplierLedgerEntry.findFirst({
    where: {
      direction: "CHARGE",
      OR: [
        { purchaseId: purchase.id },
        ...(purchase.supplierId
          ? [
              {
                purchaseId: null,
                supplierId: purchase.supplierId,
                note: `Purchase ${purchase.id.slice(-6)}`,
              },
            ]
          : []),
      ],
    },
  });

  const goods = purchase.items.reduce((s, it) => s + lineAmount(it.qtyMilli, it.supplierUnitCostPaisa), 0);
  const extras =
    purchase.freightPaisa + purchase.dutyPaisa + purchase.clearingPaisa + purchase.transportPaisa;
  const totalQty = formatQtyTotals(purchase.items.map((it) => ({ qtyMilli: it.qtyMilli, unit: unitOf(it.product) })));

  const supplierBalance = purchase.supplierId
    ? await getSupplierBalance(purchase.supplierId)
    : 0;
  // Paid / owing on this one purchase (supplier payments can name it).
  const creditRow =
    purchase.onCredit && purchase.supplierId
      ? (await getCreditPurchases(purchase.supplierId)).find((p) => p.id === purchase.id)
      : undefined;

  return (
    <div>
      <PageHeader
        title={`Purchase #${purchase.number}`}
        description={`${purchase.supplier?.name ?? "Cash purchase"} · received ${purchase.date.toLocaleDateString(
          "en-PK",
          { day: "numeric", month: "long", year: "numeric" }
        )}`}
        action={
          <div className="flex gap-2">
            <Link href="/purchases">
              <Button variant="secondary">← All purchases</Button>
            </Link>
            {can(user.access, "purchaseEdit") && purchase.status === "ACTIVE" && isToday(purchase.createdAt) && (
              <Link href={`/purchases/${purchase.id}/edit`}>
                <Button>Edit</Button>
              </Link>
            )}
          </div>
        }
      />

      {purchase.status === "VOIDED" ? (
        <p className="mb-4 border border-bad/40 bg-bad-soft px-3 py-2 text-sm font-semibold text-bad">
          VOIDED{purchase.voidReason ? ` — ${purchase.voidReason}` : ""}. Its {purchase.noStock ? "" : "stock and "}supplier charge were reversed;
          the record is kept for history.
        </p>
      ) : (
        can(user.access, "purchaseVoid") && (
          <div className="mb-4">
            <VoidPurchase purchaseId={purchase.id} number={purchase.number} noStock={purchase.noStock} />
          </div>
        )
      )}

      <div className="mb-6 flex flex-wrap gap-2">
        {purchase.isImport ? (
          <Badge tone="neutral">Import — landed cost applied</Badge>
        ) : (
          <Badge tone="neutral">Local purchase</Badge>
        )}
        {purchase.noStock && <Badge tone="neutral">Not added to stock — bought for outside sale</Badge>}
        {purchase.onCredit ? (
          <Badge tone="amber">On credit — added to payables</Badge>
        ) : purchase.paidFrom ? (
          <Badge tone="green">Paid from {purchase.paidFromAccount?.name ?? (purchase.paidFrom === "CASH" ? "cash" : "bank")}</Badge>
        ) : (
          <Badge tone="neutral">Paid — not recorded in cash/bank (old purchase)</Badge>
        )}
        {purchase.purchaseOrder && (
          <Link href={`/purchase-orders/${purchase.purchaseOrder.id}/print`}>
            <Badge tone="neutral">From PO-{purchase.purchaseOrder.number}</Badge>
          </Link>
        )}
      </div>

      <Panel className="mb-6">
        <div className="tablewrap">
        <table className="rtable w-full min-w-[720px] text-[15px]">
          <thead className="border-b border-line text-left text-ink-muted">
            <tr>
              <th className="h-11 px-4 py-3 font-medium">Product</th>
              <th className="h-11 px-4 py-3 font-medium">Qty</th>
              <th className="h-11 px-4 py-3 font-medium">Supplier cost /unit</th>
              <th className="h-11 px-4 py-3 font-medium">Landed cost /unit</th>
              <th className="h-11 px-4 py-3 font-medium">Line total (landed)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {purchase.items.map((it) => (
              <tr key={it.id}>
                <td className="h-11 px-4 py-3" data-label="Product">
                  {can(user.access, "productEdit") ? (
                    <Link
                      href={`/products/${it.productId}/edit`}
                      className="font-medium text-ink underline-offset-2 hover:underline"
                    >
                      {it.product.code} — {it.product.name}
                    </Link>
                  ) : (
                    <span className="font-medium text-ink">
                      {it.product.code} — {it.product.name}
                    </span>
                  )}
                  {productDetails(it.product, it.color?.name) && (
                    <span className="text-ink-muted"> {productDetails(it.product, it.color?.name)}</span>
                  )}
                </td>
                <td className="px-4 py-3 text-ink-muted" data-label="Qty">{formatQtyUnit(it.qtyMilli, unitOf(it.product))}</td>
                <td className="px-4 py-3 text-ink-muted" data-label="Supplier cost /unit">
                  {formatPKR(it.supplierUnitCostPaisa)}
                </td>
                <td className="h-11 px-4 py-3" data-label="Landed cost /unit">
                  <span className="font-medium">{formatPKR(it.landedUnitCostPaisa)}</span>
                  {it.landedUnitCostPaisa > it.supplierUnitCostPaisa && (
                    <span className="ml-1 text-xs text-ink-muted">
                      (+{formatPKR(it.landedUnitCostPaisa - it.supplierUnitCostPaisa)})
                    </span>
                  )}
                </td>
                <td className="px-4 py-3 text-ink" data-label="Line total (landed)">
                  {formatPKR(lineAmount(it.qtyMilli, it.landedUnitCostPaisa))}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t border-line bg-surface-alt">
            <tr>
              <td className="h-11 px-4 py-3 font-medium">
                {purchase.items.length} line{purchase.items.length === 1 ? "" : "s"}
              </td>
              <td className="h-11 px-4 py-3 font-medium">{totalQty}</td>
              <td className="h-11 px-4 py-3" colSpan={2} />
              <td className="px-4 py-3 font-semibold text-ink">
                {formatPKR(goods + extras)}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
      </Panel>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Panel className="p-5">
          <h2 className="mb-3 font-semibold text-ink">Cost breakdown</h2>
          <div className="text-[15px]">
            <Row label="Goods value" value={formatPKR(goods)} />
            {purchase.freightPaisa > 0 && (
              <Row label="Freight" value={formatPKR(purchase.freightPaisa)} />
            )}
            {purchase.dutyPaisa > 0 && (
              <Row label="Customs duty" value={formatPKR(purchase.dutyPaisa)} />
            )}
            {purchase.clearingPaisa > 0 && (
              <Row label="Clearing" value={formatPKR(purchase.clearingPaisa)} />
            )}
            {purchase.transportPaisa > 0 && (
              <Row label="Local transport" value={formatPKR(purchase.transportPaisa)} />
            )}
            <div className="mt-2 border-t border-line pt-2">
              <Row label="Total landed cost" value={formatPKR(goods + extras)} strong />
            </div>
          </div>
          {extras > 0 && (
            <p className="mt-3 text-xs text-ink-muted">
              Extras are spread across the lines by value, which is where each line&apos;s landed
              cost per unit comes from.
            </p>
          )}
        </Panel>

        <Panel className="p-5">
          <h2 className="mb-3 font-semibold text-ink">Payment & stock</h2>
          <div className="text-[15px]">
            {purchase.onCredit && purchase.supplier ? (
              <>
                <Row
                  label="Added to payables"
                  value={charge ? formatPKR(charge.amountPaisa) : "—"}
                />
                <Row
                  label={`Owed to ${purchase.supplier.name} now`}
                  value={
                    supplierBalance > 0
                      ? formatPKR(supplierBalance)
                      : supplierBalance < 0
                        ? `Nothing — ${formatPKR(-supplierBalance)} advance with them`
                        : "Settled"
                  }
                />
                {voided ? (
                  <Row label="This purchase" value="Voided — its charge is reversed" />
                ) : creditRow && (
                  <>
                    <Row label="Paid on this purchase" value={formatPKR(creditRow.paidPaisa)} />
                    <Row label="Still owing on it" value={creditRow.owingPaisa > 0 ? formatPKR(creditRow.owingPaisa) : "Paid"} />
                  </>
                )}
                <Link
                  href={`/suppliers/${purchase.supplier.id}`}
                  className="mt-2 inline-block text-ink-muted underline hover:text-ink"
                >
                  {voided ? "Supplier account →" : "Pay the supplier →"}
                </Link>
              </>
            ) : purchase.moneyMoves.length > 0 ? (
              <>
                <Row
                  label={`Paid from ${purchase.moneyMoves[0].account.name}`}
                  value={formatPKR(paidOut)}
                />
                {paidBack > 0 && <Row label="Put back when voided" value={formatPKR(paidBack)} />}
              </>
            ) : (
              <p className="text-ink-muted">
                Not on credit — nothing was added to supplier payables.
                {!purchase.paidFrom && " Entered before purchases were taken out of cash/bank."}
              </p>
            )}

            <div className="mt-4 border-t border-line pt-3">
              <Row label="Added to stock" value={purchase.noStock ? "Nothing (bought for outside sale)" : totalQty} />
              {voided && !purchase.noStock && <Row label="Taken back out when voided" value={totalQty} />}
              <Row
                label="Stock movements recorded"
                value={String(purchase.movements.length)}
              />
            </div>
          </div>

          {purchase.notes && (
            <div className="mt-4 border-t border-line pt-3">
              <p className="text-xs font-medium text-ink-muted">Notes</p>
              <p className="mt-1 text-sm text-ink">{purchase.notes}</p>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
