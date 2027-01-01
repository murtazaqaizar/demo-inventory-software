import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { formatPKR } from "@/lib/money";
import { getAccountOptions } from "@/lib/money-accounts";
import { chequeTotals } from "@/lib/cheque-totals";
import { getWalkInOutstanding } from "@/lib/receivables";
import {
  Badge,
  EmptyState,
  GroupBySwitch,
  GroupRow,
  Panel,
  PageHeader,
  rowClass,
  tableClass,
  tdClass,
  tdNumClass,
  thClass,
  thNumClass,
} from "@/components/ui";
import { AddCheque, ChequeStatusButtons } from "./cheque-forms";

const statusTone = { PENDING: "amber", CLEARED: "green", BOUNCED: "red" } as const;
const statusLabel = { PENDING: "Pending", CLEARED: "Cleared", BOUNCED: "Bounced" } as const;

export default async function ChequesPage({
  searchParams,
}: {
  searchParams: Promise<{ group?: string }>;
}) {
  const user = await requirePage("cheques");
  const canAdd = can(user.access, "chequeAdd");
  const canSetStatus = can(user.access, "chequeStatus");

  const sp = await searchParams;
  const group = sp.group === "month" ? "month" : "status";

  const customers = canAdd
    ? await prisma.customer.findMany({ where: { isCashCustomer: false }, orderBy: { name: "asc" }, select: { id: true, name: true } })
    : [];
  const accounts = canSetStatus ? await getAccountOptions() : [];
  const cheques = await prisma.cheque.findMany({
    include: {
      account: { select: { name: true } },
      invoicePayment: { select: { invoice: { select: { id: true, number: true } } } },
    },
    orderBy:
      group === "month"
        ? { chequeDate: "desc" }
        : [{ status: "asc" }, { chequeDate: "desc" }],
  });

  // A walk-in's bounced cheque has no customer to owe it, so the bill is named here.
  const walkInOwes = new Map(
    cheques.some((c) => c.status === "BOUNCED" && c.invoicePayment)
      ? (await getWalkInOutstanding())?.bills.map((b) => [b.id, b.balancePaisa])
      : []
  );

  const rows = cheques.map((c) => ({
    c,
    key:
      group === "month"
        ? c.chequeDate.toLocaleDateString("en-PK", { month: "long", year: "numeric" })
        : statusLabel[c.status],
  }));

  const groups = rows.reduce<{ key: string; items: typeof rows }[]>((acc, r) => {
    const last = acc[acc.length - 1];
    if (last && last.key === r.key) last.items.push(r);
    else acc.push({ key: r.key, items: [r] });
    return acc;
  }, []);

  return (
    <div>
      <PageHeader
        title="Cheques"
        description="Track every cheque — received and issued — through pending → cleared / bounced. Clearing a cheque moves money into or out of the account you pick."
      />

      {canAdd && (
        <div className="mb-6">
          <AddCheque customers={customers} />
        </div>
      )}

      {cheques.length === 0 ? (
        <Panel>
          <EmptyState>No cheques recorded yet.</EmptyState>
        </Panel>
      ) : (
        <Panel>
          <div className="flex flex-wrap items-center gap-2.5 border-b border-line px-4 py-4 md:px-6">
            <GroupBySwitch
              basePath="/cheques"
              current={group}
              options={[
                { value: "status", label: "Status" },
                { value: "month", label: "Month" },
              ]}
            />
          </div>

          <div className="tablewrap">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Type</th>
                  <th className={thClass}>Cheque #</th>
                  <th className={thClass}>Bank</th>
                  <th className={thClass}>Party</th>
                  <th className={thClass}>{group === "month" ? "Status" : "Date"}</th>
                  <th className={thNumClass}>Amount</th>
                  {canSetStatus && <th className={thClass}>Action</th>}
                </tr>
              </thead>
              <tbody>
                {groups.map((g) => {
                  const sum = chequeTotals(g.items.map((r) => r.c));
                  const parts = [
                    sum.inPaisa > 0 ? `In ${formatPKR(sum.inPaisa)}` : null,
                    sum.outPaisa > 0 ? `Out ${formatPKR(sum.outPaisa)}` : null,
                    sum.bouncedCount > 0 ? `${group === "month" ? `${sum.bouncedCount} bounced ` : ""}${formatPKR(sum.bouncedPaisa)}` : null,
                  ].filter(Boolean);
                  return (
                    <GroupRow
                      key={g.key}
                      label={g.key}
                      labelSpan={4}
                      aggregateSpan={canSetStatus ? 3 : 2}
                      aggregate={
                        <>
                          {g.items.length} cheque{g.items.length > 1 ? "s" : ""} · {parts.join(" · ")}
                        </>
                      }
                    >
                      {g.items.map(({ c }) => (
                        <tr key={c.id} className={rowClass}>
                          <td className={tdClass} data-label="Type">
                            <Badge tone="neutral">
                              {c.direction === "RECEIVED" ? "In" : "Out"}
                            </Badge>
                          </td>
                          <td className={`${tdClass} font-mono`} data-label="Cheque #">
                            {c.number}
                          </td>
                          <td className={tdClass} data-label="Bank">
                            {c.bank}
                          </td>
                          <td className={`${tdClass} text-ink-muted`} data-label="Party">
                            {c.partyName ?? "—"}
                            {c.status === "BOUNCED" && c.invoicePayment && walkInOwes.has(c.invoicePayment.invoice.id) && (
                              <span className="block text-[13px] text-bad">
                                <Link href={`/billing/${c.invoicePayment.invoice.id}/print`} className="underline">
                                  Bill #{c.invoicePayment.invoice.number}
                                </Link>{" "}
                                is owed again: {formatPKR(walkInOwes.get(c.invoicePayment.invoice.id)!)}
                              </span>
                            )}
                          </td>
                          {/* Never repeat the grouping key in a column. */}
                          <td
                            className={`${tdClass} ${group === "month" ? "" : "font-mono text-ink-muted"}`}
                            data-label={group === "month" ? "Status" : "Date"}
                          >
                            {group === "month" ? (
                              <Badge tone={statusTone[c.status]}>{statusLabel[c.status]}</Badge>
                            ) : (
                              c.chequeDate.toLocaleDateString("en-PK")
                            )}
                          </td>
                          <td className={`${tdNumClass} font-medium`} data-label="Amount">
                            {formatPKR(c.amountPaisa)}
                          </td>
                          {canSetStatus && (
                            <td className={tdClass} data-label="Action">
                              {c.status === "PENDING" ? (
                                <ChequeStatusButtons chequeId={c.id} direction={c.direction} accounts={accounts} />
                              ) : c.status === "CLEARED" && c.account ? (
                                <span className="text-[13px] text-ink-muted">
                                  {c.direction === "RECEIVED" ? "Into" : "From"} {c.account.name}
                                </span>
                              ) : (
                                <span className="text-ink-faint">—</span>
                              )}
                            </td>
                          )}
                        </tr>
                      ))}
                    </GroupRow>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </div>
  );
}
