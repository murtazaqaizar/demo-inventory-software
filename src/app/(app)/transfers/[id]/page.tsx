import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { formatQtyUnit, unitOf } from "@/lib/qty";
import { PRODUCT_BRAND, PRODUCT_UNIT } from "@/lib/products";
import { productLabel } from "@/lib/product-label";
import { docTitle } from "@/lib/doc-title";
import { getBusinessSettings } from "@/lib/settings";
import { dateFieldOf } from "@/lib/letterhead";
import { PrintSheet } from "@/components/print-sheet";
import { PrintButton } from "@/components/print-button";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const t = await prisma.stockTransfer.findUnique({ where: { id }, select: { number: true } });
  return docTitle("Stock Transfer", t ? `#${t.number}` : "", null);
}

// The transfer slip — printed to travel with the goods. Lines come from the
// transfer's "into" movements (each line is one out + one in).
export default async function TransferSlipPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePage("transfers");
  const { id } = await params;
  const settings = await getBusinessSettings();

  const t = await prisma.stockTransfer.findUnique({
    where: { id },
    include: {
      fromLocation: { select: { name: true } },
      toLocation: { select: { name: true } },
      movements: {
        where: { qtyMilli: { gt: 0 } },
        orderBy: { product: { code: "asc" } },
        include: { product: { include: { ...PRODUCT_UNIT, ...PRODUCT_BRAND } }, color: { select: { name: true } } },
      },
    },
  });
  if (!t) notFound();

  return (
    <div>
      <div className="no-print mb-4 flex items-center justify-between gap-2">
        <Link href="/transfers" className="text-sm text-ink-muted underline hover:text-ink">
          ← Back to transfers
        </Link>
        <PrintButton label="Print / Save as PDF" />
      </div>

      <PrintSheet settings={settings} documentDate={t.createdAt}>
        <div className="flex items-start justify-between border-b border-line-strong pb-4">
          <p className="text-lg font-semibold">STOCK TRANSFER</p>
          <div className="text-right">
            <p className="text-sm">#{t.number}</p>
            {!dateFieldOf(settings) && (
              <p className="text-xs text-ink-muted">
                {t.createdAt.toLocaleDateString("en-PK", { year: "numeric", month: "short", day: "numeric" })}
              </p>
            )}
          </div>
        </div>

        <div className="mt-4 flex justify-between gap-6 text-sm">
          <div>
            <p className="text-ink-muted">From</p>
            <p className="font-medium">{t.fromLocation.name}</p>
          </div>
          <div className="text-center">
            <p className="text-ink-muted">To</p>
            <p className="font-medium">{t.toLocation.name}</p>
          </div>
          <div className="text-right">
            <p className="text-ink-muted">Entered by</p>
            <p className="font-medium">{t.username}</p>
          </div>
        </div>

        <table className="mt-6 w-full text-sm">
          <thead>
            <tr className="border-b border-line-strong text-left text-ink-muted">
              <th className="py-2">Code</th>
              <th className="py-2">Item</th>
              <th className="py-2 text-right font-mono">Qty</th>
            </tr>
          </thead>
          <tbody>
            {t.movements.map((m) => (
              <tr key={m.id} className="border-b border-line">
                <td className="py-2 font-mono text-ink-muted">{m.product.code}</td>
                <td className="py-2 font-medium">{productLabel(m.product, m.color?.name)}</td>
                <td className="py-2 text-right font-mono">{formatQtyUnit(m.qtyMilli, unitOf(m.product))}</td>
              </tr>
            ))}
          </tbody>
        </table>

        {t.note && <p className="mt-4 text-sm">Note: {t.note}</p>}

        <div className="mt-16 flex justify-between gap-10 text-sm">
          <div className="w-1/2 border-t border-line-strong pt-2 text-ink-muted">Sent by ({t.fromLocation.name})</div>
          <div className="w-1/2 border-t border-line-strong pt-2 text-right text-ink-muted">Received by ({t.toLocation.name})</div>
        </div>
      </PrintSheet>
    </div>
  );
}
