// Stock ledger by brand and model (client request 2026-12-05): pick a brand,
// optionally a model or one product, and see every product's stock in and out
// with a running balance — a summary first, then each product's ledger. The
// same rows as one product's ledger (/products/[id]/ledger), just many at once.

import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { formatQty, unitOf, unitShort } from "@/lib/qty";
import { colorsOf } from "@/lib/variants";
import { listBrands, listLocations } from "@/lib/products";
import { productLabel } from "@/lib/product-label";
import { buildLedgers } from "@/lib/product-ledger";
import { getBusinessSettings } from "@/lib/settings";
import { PrintSheet } from "@/components/print-sheet";
import { PrintButton } from "@/components/print-button";
import { LedgerTable, ledgerDay as day } from "@/components/ledger-table";
import { Button, EmptyState, Input, Label, PageHeader, Panel, Select } from "@/components/ui";

export const metadata = { title: "Stock ledger by brand" };

// "none" picks the products that have no brand set.
const NO_BRAND = "none";
// A brand with hundreds of products would make a page nobody can print; past
// this, the owner narrows it with a model.
const MAX_PRODUCTS = 80;

export default async function StockLedgerPage({
  searchParams,
}: {
  searchParams: Promise<{ brand?: string; model?: string; product?: string; location?: string; from?: string; to?: string; all?: string }>;
}) {
  const user = await requirePage("stockLedger");
  const showCost = can(user.access, "costs");
  const sp = await searchParams;
  const brandId = sp.brand ?? "";
  const model = sp.model ?? "";
  const showAll = sp.all === "1";

  const [settings, brands, locations] = await Promise.all([getBusinessSettings(), listBrands(), listLocations()]);
  const brandName = brandId === NO_BRAND ? "No brand" : brands.find((b) => b.id === brandId)?.name;

  // Every product of the brand (inactive ones too: their history still counts).
  const brandProducts = brandName
    ? await prisma.product.findMany({
        where: { brandId: brandId === NO_BRAND ? null : brandId },
        select: { id: true, code: true, name: true, size: true, variant: true, model: true, brand: { select: { name: true } } },
        orderBy: [{ model: "asc" }, { name: "asc" }, { size: "asc" }, { code: "asc" }],
      })
    : [];
  const models = [...new Set(brandProducts.map((p) => p.model?.trim()).filter((m): m is string => !!m))].sort();
  const inModel = model ? brandProducts.filter((p) => (p.model?.trim() ?? "") === model) : brandProducts;
  const picked = sp.product ? inModel.filter((p) => p.id === sp.product) : inModel;
  const capped = picked.slice(0, MAX_PRODUCTS);

  const location = locations.find((l) => l.id === sp.location);
  const ledgers = await buildLedgers(
    capped.map((p) => p.id),
    { from: sp.from, to: sp.to, locationId: location?.id }
  );
  // Products with nothing before or during the period say nothing; hide them
  // unless asked, so the printout is only the products that moved.
  const shown = showAll ? ledgers : ledgers.filter((l) => l.rows.length > 0 || l.opening !== 0);
  const hidden = ledgers.length - shown.length;

  const fromDate = ledgers[0]?.fromDate ?? null;
  const toDate = ledgers[0]?.toDate ?? null;
  const period =
    fromDate || toDate
      ? `${fromDate ? day(fromDate) : "Start"} – ${toDate ? day(toDate) : day(new Date())}`
      : "All transactions";
  const showLocation = locations.length > 1 && !location;
  const title = [brandName, model].filter(Boolean).join(" · ");

  const th = "border border-black/40 px-2 py-1.5 font-semibold";
  const td = "border border-black/40 px-2 py-1.5 align-middle";
  const num = `${td} text-right font-mono whitespace-nowrap`;

  return (
    <div>
      <PageHeader
        title={title ? `Stock ledger · ${title}` : "Stock ledger"}
        description={
          title
            ? [location?.name, period].filter(Boolean).join(" · ")
            : "Pick a brand to see every product's stock in and out, with a running balance."
        }
        action={shown.length > 0 ? <PrintButton label="Print / PDF" /> : undefined}
      />

      <div className="no-print mb-4">
        <Panel>
          <form method="get" className="flex flex-wrap items-end gap-2.5 px-4 py-4 md:px-6">
            <div>
              <Label htmlFor="brand">Brand</Label>
              <Select id="brand" name="brand" defaultValue={brandId} className="w-auto">
                <option value="">Choose a brand…</option>
                {brands.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
                <option value={NO_BRAND}>No brand</option>
              </Select>
            </div>
            {brandName && (
              <div>
                <Label htmlFor="model">Model</Label>
                <Select id="model" name="model" defaultValue={model} className="w-auto">
                  <option value="">All models</option>
                  {models.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            {brandName && inModel.length > 1 && (
              <div>
                <Label htmlFor="product">Product</Label>
                <Select id="product" name="product" defaultValue={sp.product ?? ""} className="w-auto max-w-[280px]">
                  <option value="">All products</option>
                  {inModel.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.code} - {productLabel(p)}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            {locations.length > 1 && (
              <div>
                <Label htmlFor="location">Location</Label>
                <Select id="location" name="location" defaultValue={location?.id ?? ""} className="w-auto">
                  <option value="">All locations</option>
                  {locations.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            <div>
              <Label htmlFor="from">From</Label>
              <Input id="from" type="date" name="from" defaultValue={sp.from ?? ""} className="w-auto font-mono" />
            </div>
            <div>
              <Label htmlFor="to">To</Label>
              <Input id="to" type="date" name="to" defaultValue={sp.to ?? ""} className="w-auto font-mono" />
            </div>
            <label className="flex items-center gap-2 pb-2.5 text-[15px] text-ink">
              <input type="checkbox" name="all" value="1" defaultChecked={showAll} className="h-4 w-4 accent-[var(--color-accent)]" />
              Include products with no movement
            </label>
            <Button type="submit" variant="secondary">Show</Button>
            <Link href="/stock-ledger">
              <Button type="button" variant="quiet">Clear</Button>
            </Link>
          </form>
          {brandName && (
            <p className="border-t border-line px-4 py-2.5 text-[13px] text-ink-muted md:px-6">
              Changed the brand? Press Show to load its models.
              {picked.length > MAX_PRODUCTS &&
                ` This brand has ${picked.length} products; the first ${MAX_PRODUCTS} are shown. Pick a model to narrow it.`}
            </p>
          )}
        </Panel>
      </div>

      {!brandName ? (
        <Panel>
          <EmptyState>Choose a brand above, then press Show.</EmptyState>
        </Panel>
      ) : brandProducts.length === 0 ? (
        <Panel>
          <EmptyState>No products have this brand yet.</EmptyState>
        </Panel>
      ) : shown.length === 0 ? (
        <Panel>
          <EmptyState>
            No stock movements for these products in this period.
            {hidden > 0 && " Tick “Include products with no movement” to list them anyway."}
          </EmptyState>
        </Panel>
      ) : (
        <PrintSheet settings={settings}>
          <div className="border-b border-line-strong pb-3">
            <p className="text-lg font-semibold">Stock Ledger Report</p>
            <p className="text-sm">
              Brand: {brandName}
              {model && ` · Model: ${model}`} ({period})
            </p>
            <p className="text-xs text-ink-muted">
              {shown.length} product{shown.length === 1 ? "" : "s"}
              {location && ` · Location: ${location.name}`}
              {hidden > 0 && ` · ${hidden} with no movement not shown`}
            </p>
          </div>

          {/* Summary: one line per product, so the whole brand reads at a glance. */}
          {shown.length > 1 && (
            <table className="mt-3 w-full border-collapse text-[12px]">
              <thead>
                <tr className="text-left">
                  <th className={th}>Item</th>
                  <th className={th}>Model</th>
                  <th className={`${th} text-right`}>Balance B/F</th>
                  <th className={`${th} text-right`}>Qty In</th>
                  <th className={`${th} text-right`}>Qty Out</th>
                  <th className={`${th} text-right`}>Closing</th>
                </tr>
              </thead>
              <tbody>
                {shown.map(({ product, opening, totalIn, totalOut, closing }) => (
                  <tr key={product.id} className="break-inside-avoid">
                    <td className={td}>
                      <a href={`#p-${product.id}`} className="hover:underline">
                        {product.code} - {productLabel(product)}
                      </a>
                    </td>
                    <td className={td}>{product.model || "-"}</td>
                    <td className={num}>{formatQty(opening)}</td>
                    <td className={`${num} text-ok`}>{formatQty(totalIn)}</td>
                    <td className={`${num} text-bad`}>{formatQty(totalOut)}</td>
                    <td className={`${num} text-accent`}>
                      {formatQty(closing)} {unitShort(unitOf(product))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {shown.map((l) => {
            const colors = colorsOf(l.product);
            return (
              <section key={l.product.id} id={`p-${l.product.id}`} className="mt-6">
                <p className="text-sm font-semibold">
                  {l.product.code} - {productLabel(l.product)}
                </p>
                <p className="text-xs text-ink-muted">
                  Unit: {unitShort(unitOf(l.product))}
                  <Link href={`/products/${l.product.id}/ledger`} className="no-print ml-3 text-accent hover:underline">
                    Open this product&apos;s ledger →
                  </Link>
                </p>
                <LedgerTable
                  opening={l.opening}
                  rows={l.rows}
                  totalIn={l.totalIn}
                  totalOut={l.totalOut}
                  closing={l.closing}
                  showLocation={showLocation}
                  showColor={colors.length > 0}
                  showCost={showCost}
                />
              </section>
            );
          })}

          <p className="mt-3 text-right text-[11px] italic text-ink-muted">
            Printed on{" "}
            {new Date().toLocaleString("en-PK", {
              year: "numeric",
              month: "short",
              day: "2-digit",
              hour: "numeric",
              minute: "2-digit",
            })}
            {user.name ? ` by ${user.name}` : ""} · {settings.name}
          </p>
        </PrintSheet>
      )}
    </div>
  );
}
