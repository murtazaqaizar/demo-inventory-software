// What makes up "Free samples" and "Stock losses & corrections" on the income
// statement: every entry, who made it, and (owner) a way to take out a mistake.

import Link from "next/link";
import { isOwner, requirePage } from "@/lib/guards";
import { resolvePeriod } from "@/lib/reports";
import { getStockEntryList, type HandEntry } from "@/lib/stock-entry-list";
import { formatPKR } from "@/lib/money";
import { formatQtyUnit } from "@/lib/qty";
import { EmptyState, PageHeader, Panel, rowClass, tableClass, tdClass, tdNumClass, thClass, thNumClass } from "@/components/ui";
import { EntriesTable, type EntryRow } from "./entries-table";

export const metadata = { title: "Samples and stock corrections" };

const when = (d: Date) =>
  d.toLocaleString("en-PK", { day: "2-digit", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Asia/Karachi" });

const toRow = (e: HandEntry): EntryRow => ({
  id: e.id,
  when: when(e.date),
  label: e.label,
  item: `${e.code} · ${e.item}`,
  location: e.location,
  qty: `${e.qtyMilli > 0 ? "+" : "−"}${formatQtyUnit(Math.abs(e.qtyMilli), e.unit)}`,
  qtyMilli: e.qtyMilli,
  stockKey: e.stockKey,
  cost: formatPKR(e.unitCostPaisa),
  valuePaisa: e.valuePaisa,
  reason: e.reason,
  enteredBy: e.enteredBy ?? "Not in the log",
  removable: e.removable,
});

export default async function StockEntriesPage({
  searchParams,
}: {
  searchParams: Promise<{ month?: string; year?: string }>;
}) {
  const user = await requirePage("reports");
  const sp = await searchParams;
  const period = resolvePeriod(sp);
  const { entries, billSamples } = await getStockEntryList(period.from, period.to);

  const handSamples = entries.filter((e) => e.kind === "sample").reduce((s, e) => s - e.valuePaisa, 0);
  const onBills = billSamples.reduce((s, b) => s + b.costPaisa, 0);
  const corrections = entries.filter((e) => e.kind === "adjust").reduce((s, e) => s + e.valuePaisa, 0);
  const back = period.mode === "year" ? `/reports?year=${period.label}` : sp.month ? `/reports?month=${encodeURIComponent(sp.month)}` : "/reports";

  return (
    <div>
      <PageHeader
        title="Samples and stock corrections"
        description={`${period.label}. The entries behind “Free samples” and “Stock losses & corrections” on the income statement.`}
      />

      <Panel className="mb-6 p-4 md:p-6">
        <div className="flex justify-between gap-4 py-1 text-ink">
          <span>Free samples</span>
          <span className="font-mono">− {formatPKR(handSamples + onBills)}</span>
        </div>
        <div className="flex justify-between gap-4 py-1 text-ink">
          <span>{corrections > 0 ? "Stock corrections (gain)" : "Stock losses & corrections"}</span>
          <span className="font-mono">
            {corrections > 0 ? "+" : "−"} {formatPKR(Math.abs(corrections))}
          </span>
        </div>
      </Panel>

      <Panel className="mb-6">
        <h2 className="px-4 pt-4 font-semibold text-ink md:px-6">Entered on the Products page</h2>
        <p className="px-4 pb-3 text-[13px] text-ink-muted md:px-6">
          These have no bill or voucher. A return adds stock, a sample takes it out, and each counts at cost.
        </p>
        {/* Kept on the page when empty, so the message after removing the last one still shows. */}
        <EntriesTable rows={entries.map(toRow)} canRemove={isOwner(user.role)} />
        {entries.length === 0 && <EmptyState>No entries in this period.</EmptyState>}
      </Panel>

      <Panel className="mb-6">
        <h2 className="px-4 pb-3 pt-4 font-semibold text-ink md:px-6">Free samples on bills</h2>
        {billSamples.length === 0 ? (
          <EmptyState>No samples on bills in this period.</EmptyState>
        ) : (
          <div className="tablewrap">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Bill</th>
                  <th className={thClass}>When</th>
                  <th className={thClass}>Customer</th>
                  <th className={thClass}>Item</th>
                  <th className={thNumClass}>Quantity</th>
                  <th className={thNumClass}>Cost each</th>
                  <th className={thNumClass}>Amount</th>
                </tr>
              </thead>
              <tbody>
                {billSamples.map((b) => (
                  <tr key={b.id} className={rowClass}>
                    <td className={tdClass} data-label="Bill">
                      <Link href={`/billing/${b.invoiceId}/print`} className="font-medium text-accent hover:underline">
                        #{b.number}
                      </Link>
                    </td>
                    <td className={`${tdClass} whitespace-nowrap`} data-label="When">{when(b.date)}</td>
                    <td className={tdClass} data-label="Customer">{b.customer}</td>
                    <td className={tdClass} data-label="Item">{b.item}</td>
                    <td className={`${tdNumClass} whitespace-nowrap`} data-label="Quantity">{formatQtyUnit(b.qtyMilli, b.unit)}</td>
                    <td className={`${tdNumClass} whitespace-nowrap`} data-label="Cost each">{formatPKR(b.unitCostPaisa)}</td>
                    <td className={`${tdNumClass} whitespace-nowrap`} data-label="Amount">− {formatPKR(b.costPaisa)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Link href={back} className="text-[13px] font-medium text-accent hover:underline">
        ← Back to reports
      </Link>
    </div>
  );
}
