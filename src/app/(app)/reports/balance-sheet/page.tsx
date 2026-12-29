// The balance sheet as it stands now, on the shop's printed sheet. Owner only:
// it shows every bank balance. The figures and rules are in lib/balance-sheet.

import Link from "next/link";
import { requireOwnerPage } from "@/lib/guards";
import { getBalanceSheet, type SheetLine } from "@/lib/balance-sheet";
import { getBusinessSettings } from "@/lib/settings";
import { formatPKR } from "@/lib/money";
import { PrintSheet } from "@/components/print-sheet";
import { PrintButton } from "@/components/print-button";
import { PageHeader } from "@/components/ui";

export const metadata = { title: "Balance sheet" };

function Section({ title, lines, totalLabel, total }: { title: string; lines: SheetLine[]; totalLabel: string; total: number }) {
  return (
    <tbody>
      <tr>
        <th colSpan={2} scope="colgroup" className="pb-1 pt-5 text-left text-sm font-semibold">
          {title}
        </th>
      </tr>
      {lines.map((l) => (
        <tr key={l.label} className="border-b border-line">
          <td className="py-1.5 pr-3">{l.label}</td>
          <td className="whitespace-nowrap py-1.5 text-right font-mono">{formatPKR(l.amountPaisa)}</td>
        </tr>
      ))}
      <tr className="border-t border-black/60 font-semibold">
        <td className="py-1.5 pr-3">{totalLabel}</td>
        <td className="whitespace-nowrap py-1.5 text-right font-mono">{formatPKR(total)}</td>
      </tr>
    </tbody>
  );
}

export default async function BalanceSheetPage() {
  const user = await requireOwnerPage();
  const [sheet, settings] = await Promise.all([getBalanceSheet(), getBusinessSettings()]);
  const printed = sheet.asAt.toLocaleString("en-PK", { year: "numeric", month: "short", day: "2-digit", hour: "numeric", minute: "2-digit" });

  return (
    <div>
      <PageHeader
        title="Balance sheet"
        description="What the shop owns, what it owes, and your share, as of now."
        action={<PrintButton label="Print / PDF" />}
      />
      <p className="no-print mb-4 flex flex-wrap gap-4 text-sm">
        <Link href="/reports" className="text-accent hover:underline">
          ← Reports
        </Link>
        <a href="/api/export/balance-sheet" download className="text-accent hover:underline">
          ↓ Download for Excel
        </a>
      </p>

      <PrintSheet settings={settings} documentDate={sheet.asAt}>
        <div className="border-b border-line-strong pb-3">
          <p className="text-lg font-semibold">Balance Sheet</p>
          <p className="text-sm">As at {printed}</p>
        </div>

        <table className="w-full text-[13px]">
          <Section title="Assets: what you own" lines={sheet.assets} totalLabel="Total assets" total={sheet.totalAssetsPaisa} />
          <Section title="Liabilities: what you owe" lines={sheet.liabilities} totalLabel="Total liabilities" total={sheet.totalLiabilitiesPaisa} />
          <Section
            title="Owner's equity: your share"
            lines={[...sheet.equity, ...sheet.oneSided]}
            totalLabel="Total owner's equity"
            total={sheet.totalEquityPaisa}
          />
          <tbody>
            <tr className="border-y-2 border-black/60 font-semibold">
              <td className="py-2 pr-3">Liabilities + owner&apos;s equity</td>
              <td className="whitespace-nowrap py-2 text-right font-mono">
                {formatPKR(sheet.totalLiabilitiesPaisa + sheet.totalEquityPaisa)}
              </td>
            </tr>
          </tbody>
        </table>

        <p className={`mt-3 text-[13px] font-medium ${sheet.unexplainedPaisa === 0 ? "text-ok" : "text-bad"}`}>
          {sheet.unexplainedPaisa === 0
            ? "Balanced: the records explain every rupee."
            : `${formatPKR(Math.abs(sheet.unexplainedPaisa))} is not explained by the records.`}
        </p>

        {sheet.oneSided.length > 0 && (
          <div className="mt-4 text-[12px] text-ink-muted">
            <p className="font-medium text-ink">Amounts where only one side was recorded</p>
            <ul className="mt-1 space-y-1">
              {sheet.oneSided.map((l) => (
                <li key={l.label}>
                  <span className="font-medium text-ink">{l.label}:</span> {l.why}
                </li>
              ))}
            </ul>
          </div>
        )}

        <p className="mt-4 text-right text-[11px] italic text-ink-muted">
          Printed on {printed}
          {user.name ? ` by ${user.name}` : ""} · {settings.name}
        </p>
      </PrintSheet>
    </div>
  );
}
