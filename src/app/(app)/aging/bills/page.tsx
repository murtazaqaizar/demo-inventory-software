// Outstanding bills, party-wise (client request 2026-12-10): "Who owes me" as a
// printable list — one block per customer, one row per unpaid bill with its
// date, number, amount, what is still owed and how many days it has been out,
// then each party's total and a grand total. Same figures as /aging.

import Link from "next/link";
import { requirePage } from "@/lib/guards";
import { getOutstandingBills } from "@/lib/receivables";
import { formatPKR } from "@/lib/money";
import { getBusinessSettings } from "@/lib/settings";
import { PrintSheet } from "@/components/print-sheet";
import { PrintButton } from "@/components/print-button";
import { Button, EmptyState, Input, Label, PageHeader, Panel, Select } from "@/components/ui";

export const metadata = { title: "Outstanding bills" };

const day = (d: Date) => d.toLocaleDateString("en-PK", { year: "numeric", month: "short", day: "2-digit" });

export default async function OutstandingBillsPage({
  searchParams,
}: {
  searchParams: Promise<{ customer?: string; days?: string; sort?: string }>;
}) {
  const user = await requirePage("aging");
  const sp = await searchParams;
  const minDays = Math.max(0, parseInt(sp.days ?? "", 10) || 0);
  const sort = sp.sort === "amount" ? "amount" : "name";

  const [settings, all] = await Promise.all([getBusinessSettings(), getOutstandingBills()]);
  const parties = [...all].sort((a, b) => a.name.localeCompare(b.name));
  const customer = parties.find((c) => c.customerId === sp.customer);

  // "Over N days" keeps only the bills at least that old. The opening balance
  // is older than any bill, so it always stays.
  const shown = (customer ? [customer] : parties)
    .map((c) => {
      const bills = c.bills.filter((b) => b.days >= minDays);
      return { ...c, bills, totalPaisa: c.openingLeftPaisa + bills.reduce((s, b) => s + b.balancePaisa, 0) };
    })
    .filter((c) => c.totalPaisa > 0)
    .sort((a, b) => (sort === "amount" ? b.totalPaisa - a.totalPaisa : a.name.localeCompare(b.name)));

  const grand = shown.reduce((s, c) => s + c.totalPaisa, 0);
  const billCount = shown.reduce((s, c) => s + c.bills.length, 0);

  const th = "border border-black/40 px-2 py-1.5 font-semibold";
  const td = "border border-black/40 px-2 py-1.5 align-middle";
  const num = `${td} text-right font-mono whitespace-nowrap`;

  return (
    <div>
      <PageHeader
        title="Outstanding bills"
        description="Who owes me, party-wise and bill by bill: date, bill number, amount, balance and days due."
        action={shown.length > 0 ? <PrintButton label="Print / PDF" /> : undefined}
      />

      <div className="no-print mb-4">
        <Panel>
          <form method="get" className="flex flex-wrap items-end gap-2.5 px-4 py-4 md:px-6">
            <div>
              <Label htmlFor="customer">Party</Label>
              <Select id="customer" name="customer" defaultValue={customer?.customerId ?? ""} className="w-auto max-w-[280px]">
                <option value="">All parties</option>
                {parties.map((c) => (
                  <option key={c.customerId} value={c.customerId}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label htmlFor="days">Bills older than (days)</Label>
              <Input id="days" type="number" min={0} name="days" defaultValue={minDays || ""} placeholder="0" className="w-28 font-mono" />
            </div>
            <div>
              <Label htmlFor="sort">Order</Label>
              <Select id="sort" name="sort" defaultValue={sort} className="w-auto">
                <option value="name">Party name A–Z</option>
                <option value="amount">Biggest balance first</option>
              </Select>
            </div>
            <Button type="submit" variant="secondary">Show</Button>
            <Link href="/aging/bills">
              <Button type="button" variant="quiet">Clear</Button>
            </Link>
            <Link href="/aging" className="ml-auto pb-2 text-sm text-accent hover:underline">
              ← Who owes me (by age)
            </Link>
          </form>
        </Panel>
      </div>

      {shown.length === 0 ? (
        <Panel>
          <EmptyState>{all.length === 0 ? "Nobody owes you anything right now." : "No outstanding bills match these filters."}</EmptyState>
        </Panel>
      ) : (
        <PrintSheet settings={settings} documentDate={new Date()}>
          <div className="border-b border-line-strong pb-3">
            <p className="text-lg font-semibold">Outstanding Bills Report</p>
            <p className="text-sm">
              {customer ? `Party: ${customer.name}` : "All parties"}
              {minDays > 0 && ` · Bills older than ${minDays} days`} · As on {day(new Date())}
            </p>
            <p className="text-xs text-ink-muted">
              {shown.length} part{shown.length === 1 ? "y" : "ies"} · {billCount} bill{billCount === 1 ? "" : "s"} · Total due{" "}
              {formatPKR(grand)}
            </p>
          </div>

          <table className="mt-3 w-full border-collapse text-[12px]">
            <thead>
              <tr className="text-left">
                <th className={th}>Bill date</th>
                <th className={th}>Bill #</th>
                <th className={`${th} text-right`}>Bill amount</th>
                <th className={`${th} text-right`}>Balance due</th>
                <th className={`${th} text-right`}>Days due</th>
              </tr>
            </thead>
            {shown.map((c) => (
              <tbody key={c.customerId} className="break-inside-avoid">
                <tr className="bg-black/[0.04]">
                  <td colSpan={5} className={`${td} font-semibold`}>
                    <Link href={`/customers/${c.customerId}`} className="hover:underline">
                      {c.name}
                    </Link>
                    {c.phone && <span className="ml-2 font-normal text-ink-muted">{c.phone}</span>}
                  </td>
                </tr>
                {c.openingLeftPaisa > 0 && (
                  <tr>
                    <td className={td}>—</td>
                    <td className={td}>Opening balance</td>
                    <td className={num}>—</td>
                    <td className={num}>{formatPKR(c.openingLeftPaisa)}</td>
                    <td className={num}>—</td>
                  </tr>
                )}
                {c.bills.map((b) => (
                  <tr key={b.id}>
                    <td className={`${td} whitespace-nowrap`}>{day(b.date)}</td>
                    <td className={td}>
                      <Link href={`/billing/${b.id}/print`} className="hover:underline">
                        #{b.number}
                      </Link>
                      {b.isOld && <span className="ml-1 text-ink-muted">(old{b.oldBillNo ? ` ${b.oldBillNo}` : ""})</span>}
                    </td>
                    <td className={num}>{formatPKR(b.totalPaisa)}</td>
                    <td className={num}>{formatPKR(b.balancePaisa)}</td>
                    <td className={num}>{b.days}</td>
                  </tr>
                ))}
                <tr>
                  <td colSpan={3} className={`${td} text-right font-semibold`}>
                    {c.name} total ({c.bills.length} bill{c.bills.length === 1 ? "" : "s"})
                  </td>
                  <td className={`${num} font-semibold`}>{formatPKR(c.totalPaisa)}</td>
                  <td className={td} />
                </tr>
              </tbody>
            ))}
            <tfoot>
              <tr>
                <td colSpan={3} className={`${td} text-right text-[13px] font-bold`}>
                  Grand total
                </td>
                <td className={`${num} text-[13px] font-bold`}>{formatPKR(grand)}</td>
                <td className={td} />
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
      )}
    </div>
  );
}
