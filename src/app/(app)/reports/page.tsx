import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { can } from "@/lib/permissions";
import { PRODUCT_BRAND, PRODUCT_UNIT, listLocations } from "@/lib/products";
import { productLabel } from "@/lib/product-label";
import { formatQty, formatQtyTotals, formatQtyUnit, lineAmount, unitOf } from "@/lib/qty";
import { requirePage } from "@/lib/guards";
import { getIncomeStatement, resolvePeriod } from "@/lib/reports";
import { getLocationStockMap, getStockMap } from "@/lib/stock";
import { formatPKR } from "@/lib/money";
import { Badge, Panel, EmptyState, PageHeader } from "@/components/ui";

function Row({ label, value, bold, indent, href }: { label: string; value: string; bold?: boolean; indent?: boolean; href?: string }) {
  return (
    <div
      className={`flex justify-between py-1.5 ${bold ? "border-t border-line-strong font-semibold text-ink" : "text-ink-muted"}`}
    >
      <span className={indent ? "pl-4 text-ink-muted" : ""}>
        {label}
        {href && (
          <Link href={href} className="ml-2 text-[13px] font-medium text-accent hover:underline">
            See entries
          </Link>
        )}
      </span>
      <span>{value}</span>
    </div>
  );
}

export default async function ReportsPage({
  searchParams,
}: {
  searchParams: Promise<{ month?: string; year?: string }>;
}) {
  const user = await requirePage("reports");
  const sp = await searchParams;
  const period = resolvePeriod(sp);
  const { statement, perProduct } = await getIncomeStatement(period.from, period.to);
  // The same period, on the page that lists what is behind samples and corrections.
  const entriesHref = `/reports/stock-entries${period.mode === "year" ? `?year=${period.label}` : sp.month ? `?month=${encodeURIComponent(sp.month)}` : ""}`;

  // Stock reports (feature 29) + stock valuation (improvement 9)
  const everyProduct = await prisma.product.findMany({
    include: { ...PRODUCT_UNIT, ...PRODUCT_BRAND },
    orderBy: { code: "asc" },
  });
  const stock = await getStockMap(everyProduct.map((p) => p.id));
  // Hidden products too, when they still hold stock: the shop owns it, and the
  // balance sheet counts it.
  const products = everyProduct.filter((p) => p.active || (stock.get(p.id) ?? 0) !== 0);
  const hidden = products.filter((p) => !p.active);
  const lowStock = products.filter((p) => p.active && (stock.get(p.id) ?? 0) <= p.minStockMilli);
  const stockValuePaisa = products.reduce(
    (s, p) => s + lineAmount(stock.get(p.id) ?? 0, p.latestCostPaisa),
    0
  );
  // Units never add across: "1,240 pcs + 16,000 m".
  const totalQty = formatQtyTotals(products.map((p) => ({ qtyMilli: stock.get(p.id) ?? 0, unit: unitOf(p) })));

  // Stock value per location (client C) — only worth a table with two or more.
  const locations = await listLocations();
  const perLocation =
    locations.length > 1
      ? await (async () => {
          const locStock = await getLocationStockMap(products.map((p) => p.id));
          const byId = new Map(products.map((p) => [p.id, p]));
          return locations.map((l) => {
            const lines: { qtyMilli: number; unit: ReturnType<typeof unitOf> }[] = [];
            let valuePaisa = 0;
            for (const [k, q] of locStock) {
              const [pid, , lid] = k.split("|");
              const p = byId.get(pid);
              if (lid !== l.id || !p || q === 0) continue;
              lines.push({ qtyMilli: q, unit: unitOf(p) });
              valuePaisa += lineAmount(q, p.latestCostPaisa);
            }
            return { name: l.name, qty: lines.length ? formatQtyTotals(lines) : "—", valuePaisa };
          });
        })()
      : [];

  const defaultMonth = period.mode === "month" ? `${period.from.getFullYear()}-${String(period.from.getMonth() + 1).padStart(2, "0")}` : "";

  return (
    <div>
      <PageHeader
        title="Reports"
        description="Income statement, per-product profit and stock — for the owner only."
      />

      {/* Period selector */}
      <Panel className="mb-6 p-4">
        <form method="get" className="flex flex-wrap items-end gap-3">
          <label className="text-xs text-ink-muted">
            Month
            <input
              type="month"
              name="month"
              defaultValue={defaultMonth}
              className="block rounded-control border border-line-strong inline-flex h-[34px] items-center px-3.5 text-sm"
            />
          </label>
          <button type="submit" className="rounded-control border border-line-strong inline-flex h-[34px] items-center px-3.5 text-sm hover:bg-surface-alt">
            View month
          </button>
          <span className="text-line-strong">|</span>
          <label className="text-xs text-ink-muted">
            Year
            <input
              type="number"
              name="year"
              placeholder={String(new Date().getFullYear())}
              className="block w-28 rounded-control border border-line-strong inline-flex h-[34px] items-center px-3.5 text-sm"
            />
          </label>
          <button type="submit" className="rounded-control border border-line-strong inline-flex h-[34px] items-center px-3.5 text-sm hover:bg-surface-alt">
            View year
          </button>
          <span className="ml-auto text-sm font-medium text-ink-muted">Showing: {period.label}</span>
        </form>
      </Panel>

      {/* Printable reports (client requests 2026-12-10, 2026-12-12) */}
      <Panel className="mb-6 p-4">
        <p className="mb-2 text-sm font-medium text-ink">Print</p>
        <div className="flex flex-wrap gap-2 text-sm">
          {[
            { href: "/reports/sales?by=brand", label: "Sales by brand", show: true },
            { href: "/reports/sales?by=party", label: "Sales by party", show: true },
            { href: "/reports/balance-sheet", label: "Balance sheet", show: user.role === "OWNER" },
            { href: "/aging/bills", label: "Outstanding bills (party-wise, bill-wise)", show: can(user.access, "aging") },
          ]
            .filter((x) => x.show)
            .map((x) => (
              <Link
                key={x.href}
                href={x.href}
                className="rounded-control border border-line-strong px-3 py-1.5 text-ink-muted hover:bg-surface-alt"
              >
                {x.label}
              </Link>
            ))}
        </div>
      </Panel>

      {/* Exports (improvement 9) */}
      <Panel className="mb-6 p-4">
        <p className="mb-2 text-sm font-medium text-ink">Download for Excel / your accountant</p>
        <div className="flex flex-wrap gap-2 text-sm">
          {[
            { href: `/api/export/income-statement?${sp.year ? `year=${sp.year}` : `month=${defaultMonth}`}`, label: "Income statement" },
            ...(user.role === "OWNER" ? [{ href: "/api/export/balance-sheet", label: "Balance sheet" }] : []),
            { href: "/api/export/stock-valuation", label: "Stock valuation" },
            { href: "/api/export/aging", label: "Who owes me (aging)" },
            { href: "/api/export/customers", label: "Customer balances" },
            { href: "/api/export/invoices", label: "All bills" },
            { href: "/api/export/expenses", label: "Expenses" },
          ].map((x) => (
            <a
              key={x.href}
              href={x.href}
              className="rounded-control border border-line-strong px-3 py-1.5 text-ink-muted hover:bg-surface-alt"
            >
              ↓ {x.label}
            </a>
          ))}
        </div>
      </Panel>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Income statement */}
        <Panel className="p-6">
          <h2 className="mb-3 font-semibold text-ink">Income statement — {period.label}</h2>
          <div className="text-sm">
            <Row label="Sales" value={formatPKR(statement.salesPaisa)} />
            <Row label="Cost of goods sold" value={"− " + formatPKR(statement.cogsPaisa)} indent />
            <Row label="Gross profit" value={formatPKR(statement.grossPaisa)} bold />
            <Row label="Operating expenses" value={"− " + formatPKR(statement.expensesPaisa)} indent />
            <Row label="Free samples (marketing)" value={"− " + formatPKR(statement.samplesCostPaisa)} indent href={entriesHref} />
            <Row
              label={statement.stockLossPaisa < 0 ? "Stock corrections (gain)" : "Stock losses & corrections"}
              value={(statement.stockLossPaisa < 0 ? "+ " : "− ") + formatPKR(Math.abs(statement.stockLossPaisa))}
              indent
              href={entriesHref}
            />
            <Row label="Net profit" value={formatPKR(statement.netPaisa)} bold />
          </div>
          <p className="mt-3 text-[13px] text-ink-muted">
            Profit uses each product&apos;s weighted average cost at the time of sale. Owner drawings are excluded.
          </p>
        </Panel>

        {/* Stock summary + valuation */}
        <Panel className="p-6">
          <h2 className="mb-3 font-semibold text-ink">Stock summary</h2>
          <div className="mb-4 grid grid-cols-2 gap-4 text-sm sm:grid-cols-3">
            <div>
              <p className="text-ink-muted">Active products</p>
              <p className="text-[22px] font-semibold text-ink">{products.length - hidden.length}</p>
            </div>
            <div>
              <p className="text-ink-muted">Low-stock items</p>
              <p className="text-[22px] font-semibold text-ink">{lowStock.length}</p>
            </div>
            <div>
              <p className="text-ink-muted">Stock value</p>
              <p className="text-[22px] font-semibold text-ink">{formatPKR(stockValuePaisa)}</p>
              <p className="text-xs text-ink-muted">{totalQty} at average cost</p>
              {hidden.length > 0 && (
                <p className="text-xs text-ink-muted">
                  Includes stock left on {hidden.length} deleted {hidden.length === 1 ? "product" : "products"}: {hidden.map((p) => `${p.code} ${productLabel(p)}`).join(", ")}
                </p>
              )}
            </div>
          </div>
          {perLocation.length > 0 && (
            <table className="mb-4 w-full text-sm">
              <thead>
                <tr className="border-b border-line text-left text-ink-muted">
                  <th className="py-1.5 font-medium">Location</th>
                  <th className="py-1.5 font-medium">In stock</th>
                  <th className="py-1.5 text-right font-medium">Value</th>
                </tr>
              </thead>
              <tbody>
                {perLocation.map((l) => (
                  <tr key={l.name} className="border-b border-line last:border-0">
                    <td className="py-1.5 text-ink">{l.name}</td>
                    <td className="py-1.5 text-ink-muted">{l.qty}</td>
                    <td className="py-1.5 text-right font-mono text-ink">{formatPKR(l.valuePaisa)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {lowStock.length === 0 ? (
            <p className="text-sm text-ink-muted">All items above their minimum.</p>
          ) : (
            <ul className="divide-y divide-line text-sm">
              {lowStock.map((p) => (
                <li key={p.id} className="flex items-center justify-between py-2">
                  <span className="text-ink">{productLabel(p)}</span>
                  <span className="flex items-center gap-2">
                    <span className="text-ink-muted">{formatQtyUnit(stock.get(p.id) ?? 0, unitOf(p))}</span>
                    <Badge tone="red">min {formatQty(p.minStockMilli)}</Badge>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      {/* Per-product profit */}
      <Panel className="mt-6">
        <div className="tablewrap">
        <div className="border-b border-line px-4 py-3 font-semibold text-ink">
          Profit per product — {period.label}
        </div>
        {perProduct.length === 0 ? (
          <div className="p-6">
            <EmptyState>No sales in this period.</EmptyState>
          </div>
        ) : (
          <table className="rtable w-full min-w-[640px] text-sm">
            <thead className="border-b border-line text-left text-ink-muted">
              <tr>
                <th className="h-11 px-4 py-3 font-medium">Product</th>
                <th className="px-4 py-3 text-right font-medium">Qty sold</th>
                <th className="px-4 py-3 text-right font-medium">Revenue</th>
                <th className="px-4 py-3 text-right font-medium">COGS</th>
                <th className="px-4 py-3 text-right font-medium">Profit</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {perProduct.map((p) => (
                <tr key={p.productId ?? "custom"}>
                  <td className="h-11 px-4 py-3" data-label="Product">
                    <span className="font-mono text-xs text-ink-muted">{p.code}</span>{" "}
                    <span className="font-medium text-ink">{p.name}</span>
                    {p.details && <span className="text-ink-muted"> · {p.details}</span>}
                  </td>
                  <td className="h-11 px-4 py-3 text-right font-mono" data-label="Qty sold">{p.qtyMilli === null ? "—" : formatQtyUnit(p.qtyMilli, p.unit)}</td>
                  <td className="h-11 px-4 py-3 text-right font-mono" data-label="Revenue">{formatPKR(p.revenuePaisa)}</td>
                  <td className="px-4 py-3 text-right text-ink-muted" data-label="COGS">{formatPKR(p.cogsPaisa)}</td>
                  <td
                    data-label="Profit"
                    className={`px-4 py-3 text-right font-medium ${
                      p.profitPaisa < 0 ? "text-bad" : "text-ok"
                    }`}
                  >
                    {formatPKR(p.profitPaisa)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      </Panel>
    </div>
  );
}
