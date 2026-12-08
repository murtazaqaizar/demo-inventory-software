import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { PRODUCT_BRAND } from "@/lib/products";
import { productDetails } from "@/lib/product-label";
import { docTitle } from "@/lib/doc-title";
import { requirePage } from "@/lib/guards";
import { getBusinessSettings } from "@/lib/settings";
import { formatQtyTotals, formatQtyUnit } from "@/lib/qty";
import { contactLine, dateFieldOf, drawsTextHeader } from "@/lib/letterhead";
import { ItemGrid, PagedSheet } from "@/components/paged-sheet";
import { PaperSelect } from "@/components/paper-select";
import { PAPER, chunkRows, parsePaper } from "@/lib/paper";
import { PrintButton } from "@/components/print-button";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const inv = await prisma.invoice.findUnique({ where: { id }, select: { number: true, customer: true } });
  return docTitle("Challan", String(inv?.number ?? ""), inv?.customer);
}

// Delivery challan / gate pass (spec feature 17): goods leaving the premises, no prices.
export default async function ChallanPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ paper?: string }>;
}) {
  await requirePage("billing");
  const { id } = await params;
  const { paper: paperParam } = await searchParams;
  const paper = parsePaper(paperParam);
  const { rowsPerPage } = PAPER[paper];

  const settings = await getBusinessSettings();

  const invoice = await prisma.invoice.findUnique({
    where: { id },
    include: { customer: true, items: { include: { product: { include: PRODUCT_BRAND }, color: { select: { name: true } } } } },
  });
  if (!invoice) notFound();

  const totalQty = formatQtyTotals(invoice.items);
  // Fixed lines per sheet; the rest carry on onto the next one.
  const pages = chunkRows(
    invoice.items.map((it, i) => ({ it, n: i + 1 })),
    rowsPerPage,
  );

  return (
    <div>
      <div className="no-print mb-4 flex items-center justify-between">
        <a href="/billing" className="text-sm text-ink-muted underline hover:text-ink">
          ← Back to billing
        </a>
        <div className="flex items-center gap-2">
          <PaperSelect value={paper} explicit={paperParam !== undefined} />
          <PrintButton label="Print challan" />
        </div>
      </div>

      <PagedSheet
        settings={settings}
        paper={paper}
        documentDate={invoice.date}
        pages={pages.map((lines, i) => {
          const first = i === 0;
          const last = i === pages.length - 1;
          return (
            <>
              <div className="flex items-start justify-between border-b border-black pb-2">
                {drawsTextHeader(settings) ? (
                  <div>
                    <h1 className="text-xl font-bold">{settings.name}</h1>
                    <p className="text-xs text-ink-muted">{contactLine(settings)}</p>
                  </div>
                ) : (
                  // The letterhead already carries the shop name; printing it
                  // twice looks like a mistake. The spacer keeps the layout.
                  <div />
                )}
                <div className="text-right">
                  <p className="text-lg font-semibold leading-tight">DELIVERY CHALLAN</p>
                  <p>Ref #{invoice.number}</p>
                  {/* The letterhead has its own Date rule; printing a second date
                      here would just contradict it. */}
                  {!dateFieldOf(settings) && (
                    <p className="text-xs text-ink-muted">
                      {invoice.date.toLocaleDateString("en-PK", { year: "numeric", month: "short", day: "numeric" })}
                    </p>
                  )}
                  {pages.length > 1 && (
                    <p className="text-xs text-ink-muted">
                      Page {i + 1} of {pages.length}
                    </p>
                  )}
                </div>
              </div>

              {first && (
                <div className="mt-2">
                  <p className="text-ink-muted">Deliver to</p>
                  <p className="font-medium">{invoice.customer.name}</p>
                  {invoice.customer.phone && <p className="text-ink-muted">{invoice.customer.phone}</p>}
                </div>
              )}

              <ItemGrid
                columns="1.5rem minmax(0,1fr) auto"
                header={["#", "Item", "Quantity"]}
                rowCount={rowsPerPage}
                rows={lines.map(({ it, n }) => [
                  n,
                  <>
                    <span className="font-medium">{it.product?.name ?? it.description}</span>{" "}
                    {it.product && (
                      <span className="text-ink-muted">
                        {productDetails(it.product, it.color?.name)}
                      </span>
                    )}
                  </>,
                  formatQtyUnit(it.qtyMilli, it.unit),
                ])}
              />

              {last ? (
                <>
                  <div className="mt-1 flex justify-between border-t border-black pt-1 font-semibold">
                    <span>Total</span>
                    <span className="font-mono">{totalQty}</span>
                  </div>
                  <div className="mt-8 flex justify-between text-xs text-ink-muted">
                    <div className="border-t border-black pt-1">Received by (sign)</div>
                    <div className="border-t border-black pt-1">Authorised by</div>
                  </div>
                </>
              ) : (
                <p className="mt-2 text-right text-xs italic text-ink-muted">Continued on next page…</p>
              )}
            </>
          );
        })}
      />
    </div>
  );
}
