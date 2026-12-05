// The stock ledger table: opening balance, every movement with a running
// balance, and the totals. Used by one product's ledger (/products/[id]/ledger)
// and by the brand / model ledger (/stock-ledger), so both print alike.

import Link from "next/link";
import { formatPKR } from "@/lib/money";
import { formatQty } from "@/lib/qty";
import type { ProductLedgerRow } from "@/lib/product-ledger";

const day = (d: Date) => d.toLocaleDateString("en-PK", { year: "numeric", month: "short", day: "2-digit" });
// Rupees without the "Rs " and trailing .00 — the columns are already labelled.
const rs = (paisa: number) => formatPKR(paisa).replace(/^Rs /, "").replace(/\.00$/, "");

export function LedgerTable({
  opening,
  rows,
  totalIn,
  totalOut,
  closing,
  showLocation,
  showColor,
  showCost,
}: {
  opening: number;
  rows: ProductLedgerRow[];
  totalIn: number;
  totalOut: number;
  closing: number;
  showLocation: boolean;
  showColor: boolean;
  /** Cost column: the owner, or staff with "See cost prices & profit". */
  showCost: boolean;
}) {
  const th = "border border-black/40 px-2 py-1.5 font-semibold";
  const td = "border border-black/40 px-2 py-1.5 align-middle";
  const num = `${td} text-right font-mono whitespace-nowrap`;
  const textCols = 3 + (showLocation ? 1 : 0) + (showColor ? 1 : 0);

  return (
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
          {showCost && <th className={`${th} text-right`}>Cost</th>}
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
          {showCost && <td className={num}>-</td>}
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
            {showCost && <td className={`${num} text-warn`}>{rs(r.costPaisa)}</td>}
            <td className={num}>{r.ratePaisa === null ? "-" : rs(r.ratePaisa)}</td>
          </tr>
        ))}
        {rows.length === 0 && (
          <tr>
            <td className={`${td} text-center text-ink-muted`} colSpan={textCols + 3 + (showCost ? 2 : 1)}>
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
          <td className={td} colSpan={showCost ? 2 : 1} />
        </tr>
      </tfoot>
    </table>
  );
}

export { day as ledgerDay };
