import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { docTitle } from "@/lib/doc-title";
import { requireUser } from "@/lib/guards";
import { formatPKR } from "@/lib/money";
import { formatQty, unitOf, unitShort } from "@/lib/qty";
import { colorsOf } from "@/lib/variants";
import { listLocations, PRODUCT_BRAND } from "@/lib/products";
import { productLabel } from "@/lib/product-label";
import { buildProductLedger } from "@/lib/product-ledger";
import { getBusinessSettings } from "@/lib/settings";
import { PrintSheet } from "@/components/print-sheet";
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

const day = (d: Date) => d.toLocaleDateString("en-PK", { year: "numeric", month: "short", day: "2-digit" });
// Rupees without the "Rs " and trailing .00 — the columns are already labelled.
const rs = (paisa: number) => formatPKR(paisa).replace(/^Rs /, "").replace(/\.00$/, "");

export default async function ProductLedgerPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string; to?: string; color?: string; location?: string }>;
}) {
  const user = await requireUser();
  // Cost is owner-only, as on the products list.
  const owner = user.role === "OWNER";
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

  const th = "border border-black/40 px-2 py-1.5 font-semibold";
  const td = "border border-black/40 px-2 py-1.5 align-middle";
  const num = `${td} text-right font-mono whitespace-nowrap`;
  const textCols = 3 + (showLocation ? 1 : 0) + (showColor ? 1 : 0);

  return (
    <div>
      <PageHeader
        title={`Stock ledger · ${productLabel(product)}`}
        description={[product.code, locationName, period].filter(Boolean).join(" · ")}
        action={
          <div className="no-print flex flex-wrap gap-2.5">
            <Link href={`/products/${product.id}/edit`}>
              <Button variant="secondary">Edit product</Button>
            </Link>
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

        <table className="mt-3 w-full border-collapse text-[12px]">
          <thead>
            <tr className="text-left">
              <th className={th}>Date</th>
              <th className={th}>Voucher</th>
              <th className={th}>Party / detail</th>
              {showLocation && <th className={th}>Location</th>}
              {showColor && <th className={th}>Color</th>}
              <th className={`${th} text-right`}>Qty In</th>
              <th className={`${th} text-right`}>Qty Out</th>
              <th className={`${th} text-right`}>Balance</th>
              {owner && <th className={`${th} text-right`}>Cost</th>}
              <th className={`${th} text-right`}>Selling Price</th>
            </tr>
          </thead>
          <tbody>
            <tr className="text-ink-muted">
              <td className={td}>-</td>
              <td className={td}>-</td>
              <td className={td}>Balance B/F</td>
              {showLocation && <td className={td}>-</td>}
              {showColor && <td className={td}>-</td>}
              <td className={num}>-</td>
              <td className={num}>-</td>
              <td className={`${num} text-ink`}>{formatQty(opening)}</td>
              {owner && <td className={num}>-</td>}
              <td className={num}>-</td>
            </tr>
            {rows.map((r) => (
              <tr key={r.id} className="break-inside-avoid">
                <td className={`${td} whitespace-nowrap`}>{day(r.date)}</td>
                <td className={`${td} whitespace-nowrap`}>
                  {r.href ? (
                    <Link href={r.href} className="hover:underline">
                      {r.voucher}
                    </Link>
                  ) : (
                    r.voucher
                  )}
                </td>
                <td className={td}>{r.party}</td>
                {showLocation && <td className={td}>{r.location}</td>}
                {showColor && <td className={td}>{r.color ?? "-"}</td>}
                <td className={`${num} text-ok`}>{r.inMilli ? formatQty(r.inMilli) : ""}</td>
                <td className={`${num} text-bad`}>{r.outMilli ? formatQty(r.outMilli) : ""}</td>
                <td className={num}>{formatQty(r.balance)}</td>
                {owner && <td className={`${num} text-warn`}>{rs(r.costPaisa)}</td>}
                <td className={num}>{r.ratePaisa === null ? "-" : rs(r.ratePaisa)}</td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td className={`${td} text-center text-ink-muted`} colSpan={textCols + 3 + (owner ? 2 : 1)}>
                  No stock movements in this period.
                </td>
              </tr>
            )}
          </tbody>
          <tfoot>
            <tr className="font-semibold">
              <td className={td} colSpan={textCols}>
                Total
              </td>
              <td className={`${num} text-ok`}>{formatQty(totalIn)}</td>
              <td className={`${num} text-bad`}>{formatQty(totalOut)}</td>
              <td className={`${num} text-accent`}>{formatQty(closing)}</td>
              <td className={td} colSpan={owner ? 2 : 1} />
            </tr>
          </tfoot>
        </table>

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
