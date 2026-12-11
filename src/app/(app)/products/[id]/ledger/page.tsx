import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { docTitle } from "@/lib/doc-title";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { unitOf, unitShort } from "@/lib/qty";
import { colorsOf } from "@/lib/variants";
import { listLocations, PRODUCT_BRAND } from "@/lib/products";
import { productLabel } from "@/lib/product-label";
import { buildProductLedger } from "@/lib/product-ledger";
import { getBusinessSettings } from "@/lib/settings";
import { PrintSheet } from "@/components/print-sheet";
import { LedgerTable, ledgerDay as day } from "@/components/ledger-table";
import { PrintButton } from "@/components/print-button";
import { Button, Input, Label, PageHeader, Panel, Select } from "@/components/ui";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const p = await prisma.product.findUnique({
    where: { id },
    select: { name: true, size: true, variant: true, model: true, ...PRODUCT_BRAND },
  });
  return docTitle("Stock Ledger", "", p ? { name: productLabel(p) } : null);
}


export default async function ProductLedgerPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string; to?: string; color?: string; location?: string }>;
}) {
  const user = await requirePage("stockLedger");
  // Cost column: as on the products list.
  const owner = can(user.access, "costs");
  const { id } = await params;
  const { from, to, color, location } = await searchParams;

  const [settings, locations, ledger] = await Promise.all([
    getBusinessSettings(),
    listLocations(),
    buildProductLedger(id, { from, to, colorId: color || undefined, locationId: location || undefined }),
  ]);
  if (!ledger) notFound();
  const { product, opening, rows, closing, totalIn, totalOut, fromDate, toDate } = ledger;

  const unit = unitShort(unitOf(product));
  const colors = colorsOf(product);
  const colorName = colors.find((c) => c.id === color)?.name;
  const locationName = locations.find((l) => l.id === location)?.name;
  const showColor = colors.length > 0 && !color;
  const showLocation = locations.length > 1 && !location;
  const itemName = `${product.code} - ${productLabel(product)}`;
  const period =
    fromDate || toDate
      ? `${fromDate ? day(fromDate) : "Start"} – ${toDate ? day(toDate) : day(new Date())}`
      : "All transactions";


  return (
    <div>
      <PageHeader
        title={`Stock ledger · ${productLabel(product)}`}
        description={[product.code, locationName, period].filter(Boolean).join(" · ")}
        action={
          <div className="no-print flex flex-wrap gap-2.5">
            {can(user.access, "productEdit") && (
              <Link href={`/products/${product.id}/edit`}>
                <Button variant="secondary">Edit product</Button>
              </Link>
            )}
            <PrintButton label="Print / PDF" />
          </div>
        }
      />

      <div className="no-print mb-4">
        <Panel>
          <form method="get" className="flex flex-wrap items-end gap-2.5 px-4 py-4 md:px-6">
            <div>
              <Label htmlFor="from">From</Label>
              <Input id="from" type="date" name="from" defaultValue={from ?? ""} className="w-auto font-mono" />
            </div>
            <div>
              <Label htmlFor="to">To</Label>
              <Input id="to" type="date" name="to" defaultValue={to ?? ""} className="w-auto font-mono" />
            </div>
            {locations.length > 1 && (
              <div>
                <Label htmlFor="location">Location</Label>
                <Select id="location" name="location" defaultValue={location ?? ""} className="w-auto">
                  <option value="">All locations</option>
                  {locations.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            {colors.length > 0 && (
              <div>
                <Label htmlFor="color">Color</Label>
                <Select id="color" name="color" defaultValue={color ?? ""} className="w-auto">
                  <option value="">All colors</option>
                  {colors.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            <Button type="submit" variant="secondary">Filter</Button>
            <Link href={`/products/${product.id}/ledger`}>
              <Button type="button" variant="quiet">Clear</Button>
            </Link>
          </form>
        </Panel>
      </div>

      <PrintSheet settings={settings}>
        <div className="border-b border-line-strong pb-3">
          <p className="text-lg font-semibold">Stock Ledger Report</p>
          <p className="text-sm">
            Item: {itemName}
            {colorName && ` · ${colorName}`} ({period})
          </p>
          <p className="text-xs text-ink-muted">
            Unit: {unit}
            {locationName && ` · Location: ${locationName}`}
          </p>
        </div>

        <LedgerTable
          opening={opening}
          rows={rows}
          totalIn={totalIn}
          totalOut={totalOut}
          closing={closing}
          showLocation={showLocation}
          showColor={showColor}
          showCost={owner}
        />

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

      <Link href="/products" className="no-print mt-4 inline-block text-[13px] font-medium text-accent hover:underline">
        ← Back to products
      </Link>
    </div>
  );
}
