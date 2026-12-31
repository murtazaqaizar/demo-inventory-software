// Sales by brand / by party (client request 2026-12-12: "brand wise sale and
// which party"). Pick a period, then see each brand's sales, or each party's.
// A brand's name opens the party view for that brand (who bought it), and a
// party's name opens the brand view for that party (what they bought) — or,
// with a brand chosen, that party's bills for the brand. "Bill by bill" lists
// each bill (number, date, party) with the same columns.
// Same figures as the income statement on /reports.

import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { dateInputValue, dayEnd, dayStart } from "@/lib/dates";
import { listBrands } from "@/lib/products";
import { formatPKR } from "@/lib/money";
import { formatQtyUnit } from "@/lib/qty";
import { getBusinessSettings } from "@/lib/settings";
import {
  CUSTOM_ITEMS,
  CUSTOM_ITEMS_LABEL,
  NO_BRAND,
  NO_BRAND_LABEL,
  getSalesReport,
  type SalesView,
} from "@/lib/sales-report";
import { PrintSheet } from "@/components/print-sheet";
import { PrintButton } from "@/components/print-button";
import { Button, EmptyState, Input, Label, PageHeader, Panel, Select } from "@/components/ui";

export const metadata = { title: "Sales by brand / party" };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const day = (d: Date) => d.toLocaleDateString("en-PK", { year: "numeric", month: "short", day: "2-digit" });

export default async function SalesReportPage({
  searchParams,
}: {
  searchParams: Promise<{ by?: string; from?: string; to?: string; brand?: string; customer?: string }>;
}) {
  const user = await requirePage("reports");
  const showCost = can(user.access, "costs");
  const sp = await searchParams;
  const view: SalesView = sp.by === "party" ? "party" : sp.by === "bill" ? "bill" : "brand";
  const byBill = view === "bill";

  // Default period: this month so far.
  const now = new Date();
  const fromValue = sp.from && DATE.test(sp.from) ? sp.from : dateInputValue(new Date(now.getFullYear(), now.getMonth(), 1));
  const toValue = sp.to && DATE.test(sp.to) ? sp.to : dateInputValue(now);
  const from = dayStart(fromValue);
  const to = dayEnd(toValue);

  const [settings, brands, customers] = await Promise.all([
    getBusinessSettings(),
    listBrands(),
    prisma.customer.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  const brandName = (k: string) =>
    k === NO_BRAND ? NO_BRAND_LABEL : k === CUSTOM_ITEMS ? CUSTOM_ITEMS_LABEL : brands.find((b) => b.id === k)?.name;
  const brand = sp.brand && brandName(sp.brand) ? sp.brand : "";
  const customer = customers.find((c) => c.id === sp.customer);

  const { rows, totals } = await getSalesReport({ from, to, view, brand: brand || undefined, customerId: customer?.id });

  // Links keep the period and swap the view, for the drill-down from a name.
  const link = (p: { by: SalesView; brand?: string; customer?: string }) => {
    const q = new URLSearchParams({ by: p.by, from: fromValue, to: toValue });
    if (p.brand) q.set("brand", p.brand);
    if (p.customer) q.set("customer", p.customer);
    return `/reports/sales?${q}`;
  };

  const title = view === "brand" ? "Sales by Brand" : view === "party" ? "Sales by Party" : "Sales Bill by Bill";
  const filters = [brand && `Brand: ${brandName(brand)}`, customer && `Party: ${customer.name}`].filter(Boolean).join(" · ");
  const share = (p: number) => (totals.netPaisa > 0 ? `${((p / totals.netPaisa) * 100).toFixed(1)}%` : "—");
  const margin = (profit: number, net: number) => (net > 0 ? `${((profit / net) * 100).toFixed(1)}%` : "—");

  // Up to ten columns on an A4 sheet: tighter cells than the other reports.
  const th = "border border-black/40 px-1.5 py-1 font-semibold";
  const td = "border border-black/40 px-1.5 py-1 align-middle";
  const num = `${td} text-right font-mono whitespace-nowrap`;
  // Money cells drop the "Rs" (the headers carry it), and `print-compact` in
  // globals.css narrows the rest, so ten columns fit on A4.
  const rs = (paisa: number) => formatPKR(paisa).replace(/^Rs /, "");
  const qtyCell = `${td} text-right font-mono`;
  // One line per unit ("99 pcs" over "14.5 m"): units never add across.
  const qtyLines = (qty: { qtyMilli: number; unit: string }[]) =>
    qty.length
      ? qty.map((q) => (
          <div key={q.unit} className="whitespace-nowrap">
            {formatQtyUnit(q.qtyMilli, q.unit)}
          </div>
        ))
      : "—";

  return (
    <div>
      <PageHeader
        title="Sales by brand / party"
        description="How much each brand sold, or each party bought, in a period. Returns come off; voided bills and free samples don't count."
        action={rows.length > 0 ? <PrintButton label="Print / PDF" /> : undefined}
      />

      <div className="no-print mb-4">
        <Panel>
          {/* Keyed on the filters: the drill-down links navigate in place, and an
              uncontrolled form would keep showing the previous choices. */}
          <form
            key={`${view}|${fromValue}|${toValue}|${brand}|${customer?.id ?? ""}`}
            method="get"
            className="flex flex-wrap items-end gap-2.5 px-4 py-4 md:px-6"
          >
            <div>
              <Label htmlFor="by">Show</Label>
              <Select id="by" name="by" defaultValue={view} className="w-auto">
                <option value="brand">By brand</option>
                <option value="party">By party</option>
                <option value="bill">Bill by bill</option>
              </Select>
            </div>
            <div>
              <Label htmlFor="from">From</Label>
              <Input id="from" type="date" name="from" defaultValue={fromValue} className="w-auto" />
            </div>
            <div>
              <Label htmlFor="to">To</Label>
              <Input id="to" type="date" name="to" defaultValue={toValue} className="w-auto" />
            </div>
            <div>
              <Label htmlFor="brand">Brand</Label>
              <Select id="brand" name="brand" defaultValue={brand} className="w-auto max-w-[220px]">
                <option value="">All brands</option>
                {brands.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
                <option value={NO_BRAND}>{NO_BRAND_LABEL}</option>
                <option value={CUSTOM_ITEMS}>{CUSTOM_ITEMS_LABEL}</option>
              </Select>
            </div>
            <div>
              <Label htmlFor="customer">Party</Label>
              <Select id="customer" name="customer" defaultValue={customer?.id ?? ""} className="w-auto max-w-[260px]">
                <option value="">All parties</option>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </div>
            <Button type="submit" variant="secondary">Show</Button>
            <Link href={`/reports/sales?by=${view}`}>
              <Button type="button" variant="quiet">Clear</Button>
            </Link>
            <Link href="/reports" className="ml-auto pb-2 text-sm text-accent hover:underline">
              ← Reports
            </Link>
          </form>
        </Panel>
      </div>

      {rows.length === 0 ? (
        <Panel>
          <EmptyState>No sales in this period{filters ? " for these filters" : ""}.</EmptyState>
        </Panel>
      ) : (
        <PrintSheet settings={settings} documentDate={new Date()}>
          <div className="border-b border-line-strong pb-3">
            <p className="text-lg font-semibold">{title}</p>
            <p className="text-sm">
              {day(from)} to {day(to)}
              {filters && ` · ${filters}`}
            </p>
            <p className="text-xs text-ink-muted">
              {!byBill && (
                <>
                  {rows.length} {view === "brand" ? (rows.length === 1 ? "brand" : "brands") : rows.length === 1 ? "party" : "parties"} ·{" "}
                </>
              )}
              {totals.bills} bill{totals.bills === 1 ? "" : "s"} · Net sales {formatPKR(totals.netPaisa)}
            </p>
          </div>

          <div className="mt-3 overflow-x-auto">
          <table className="print-compact w-full border-collapse text-[11px]">
            <thead>
              <tr className="text-left">
                {byBill ? (
                  <>
                    <th className={th}>Bill</th>
                    <th className={th}>Date</th>
                    <th className={th}>Party</th>
                  </>
                ) : (
                  <>
                    <th className={th}>{view === "brand" ? "Brand" : "Party"}</th>
                    <th className={`${th} text-right`}>Bills</th>
                  </>
                )}
                <th className={`${th} text-right`}>Qty</th>
                <th className={`${th} text-right`}>Sales (Rs)</th>
                <th className={`${th} text-right`}>Returns (Rs)</th>
                <th className={`${th} text-right`}>Net sales (Rs)</th>
                {!byBill && <th className={`${th} text-right`}>Share</th>}
                {showCost && (
                  <>
                    <th className={`${th} text-right`}>Cost (Rs)</th>
                    <th className={`${th} text-right`}>Profit (Rs)</th>
                    <th className={`${th} text-right`}>Margin</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} className="break-inside-avoid">
                  {byBill ? (
                    <>
                      <td className={`${td} whitespace-nowrap`}>
                        {r.billId ? (
                          <Link href={`/billing/${r.billId}/print`} className="font-mono hover:underline" title="Open this bill">
                            {r.name}
                          </Link>
                        ) : (
                          <span title="A return not made against a bill">{r.name}</span>
                        )}
                        {r.date && r.date < from && <span className="text-ink-muted"> *</span>}
                      </td>
                      <td className={`${td} whitespace-nowrap`}>{r.date ? day(r.date) : "—"}</td>
                      <td className={td}>
                        <Link
                          href={link({ by: "bill", customer: r.partyId ?? undefined, brand: brand || undefined })}
                          className="hover:underline"
                          title="Only this party's bills"
                        >
                          {r.partyName}
                        </Link>
                      </td>
                    </>
                  ) : (
                    <>
                      <td className={td}>
                        <Link
                          href={
                            view === "brand"
                              ? link({ by: "party", brand: r.key, customer: customer?.id })
                              : brand
                                ? link({ by: "bill", customer: r.key, brand })
                                : link({ by: "brand", customer: r.key })
                          }
                          className="hover:underline"
                          title={
                            view === "brand"
                              ? "Which parties bought this brand"
                              : brand
                                ? "This party's bills for this brand"
                                : "Which brands this party bought"
                          }
                        >
                          {r.name}
                        </Link>
                        {view === "brand" && (
                          <Link
                            href={link({ by: "bill", brand: r.key, customer: customer?.id })}
                            className="no-print ml-1.5 text-accent hover:underline"
                            title="Every bill with this brand"
                          >
                            bills
                          </Link>
                        )}
                      </td>
                      <td className={num}>{r.bills}</td>
                    </>
                  )}
                  <td className={qtyCell}>{qtyLines(r.qty)}</td>
                  <td className={num}>{rs(r.salesPaisa)}</td>
                  <td className={num}>{r.returnsPaisa ? rs(r.returnsPaisa) : "—"}</td>
                  <td className={`${num} font-semibold`}>{rs(r.netPaisa)}</td>
                  {!byBill && <td className={num}>{share(r.netPaisa)}</td>}
                  {showCost && (
                    <>
                      <td className={num}>{rs(r.cogsPaisa)}</td>
                      <td className={`${num} ${r.profitPaisa < 0 ? "text-bad" : ""}`}>{rs(r.profitPaisa)}</td>
                      <td className={num}>{margin(r.profitPaisa, r.netPaisa)}</td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="font-bold">
                {byBill ? (
                  <td className={`${td} text-[12px]`} colSpan={3}>
                    Total · {totals.bills} bill{totals.bills === 1 ? "" : "s"}
                  </td>
                ) : (
                  <>
                    <td className={`${td} text-[12px]`}>Total</td>
                    <td className={num}>{totals.bills}</td>
                  </>
                )}
                <td className={qtyCell}>{qtyLines(totals.qty)}</td>
                <td className={num}>{rs(totals.salesPaisa)}</td>
                <td className={num}>{totals.returnsPaisa ? rs(totals.returnsPaisa) : "—"}</td>
                <td className={`${num} text-[12px]`}>{rs(totals.netPaisa)}</td>
                {!byBill && <td className={num}>{totals.netPaisa > 0 ? "100%" : "—"}</td>}
                {showCost && (
                  <>
                    <td className={num}>{rs(totals.cogsPaisa)}</td>
                    <td className={num}>{rs(totals.profitPaisa)}</td>
                    <td className={num}>{margin(totals.profitPaisa, totals.netPaisa)}</td>
                  </>
                )}
              </tr>
            </tfoot>
          </table>
          </div>

          <p className="mt-2 text-[11px] text-ink-muted">
            {view === "brand"
              ? "Bills: bills with that brand on them (one bill can hold several brands, so these don't add up to the total). Click a brand to see who bought it, or \u201cbills\u201d for each bill."
              : view === "party"
                ? brand
                  ? "Click a party to see their bills for this brand."
                  : "Click a party to see the brands they bought; on the brand view, click a brand to see who bought it."
                : `Each bill's lines${brand ? " for this brand" : ""} only; returns made against a bill come off that bill.${
                    rows.some((r) => r.date && r.date < from) ? " * Bill from before this period: only its return falls in the period." : ""
                  }`}
            {" "}Qty adds only within a unit.
          </p>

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
