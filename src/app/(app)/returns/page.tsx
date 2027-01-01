import Link from "next/link";
import { sumLines } from "@/lib/receivables";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { formatPKR } from "@/lib/money";
import {
  Badge,
  Button,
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
import { Pagination } from "@/components/list-controls";

const PAGE_SIZE = 50;

export default async function ReturnsPage({
  searchParams,
}: {
  searchParams: Promise<{ group?: string; page?: string }>;
}) {
  await requirePage("returns");

  const sp = await searchParams;
  const group = sp.group === "cust" ? "cust" : "date";

  const total = await prisma.creditNote.count();
  const page = Math.min(Math.max(1, parseInt(sp.page ?? "1", 10) || 1), Math.max(1, Math.ceil(total / PAGE_SIZE)));
  const notes = await prisma.creditNote.findMany({
    orderBy:
      group === "cust"
        ? [{ customer: { name: "asc" } }, { date: "desc" }, { number: "desc" }]
        : [{ date: "desc" }, { number: "desc" }],
    skip: (page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
    include: { customer: true, items: true },
  });

  const rows = notes.map((n) => ({
    n,
    credit: sumLines(n.items),
    key: group === "cust" ? n.customer.name : n.date.toLocaleDateString("en-PK"),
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
        title="Returns"
        description="Goods coming back. Stock is restored and the customer is credited (or refunded in cash)."
        action={
          <Link href="/returns/new">
            <Button>+ New return</Button>
          </Link>
        }
      />

      {notes.length === 0 ? (
        <Panel>
          <EmptyState>No returns recorded yet.</EmptyState>
        </Panel>
      ) : (
        <Panel>
          <div className="flex flex-wrap items-center gap-2.5 border-b border-line px-4 py-4 md:px-6">
            <GroupBySwitch
              basePath="/returns"
              current={group}
              options={[
                { value: "date", label: "Date" },
                { value: "cust", label: "Customer" },
              ]}
            />
          </div>

          <div className="tablewrap">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>#</th>
                  <th className={thClass}>{group === "cust" ? "Date" : "Customer"}</th>
                  <th className={thClass}>Settled as</th>
                  <th className={thClass}>Reason</th>
                  <th className={thNumClass}>Credit</th>
                </tr>
              </thead>
              <tbody>
                {groups.map((g) => {
                  const sum = g.items.reduce((s, r) => s + r.credit, 0);
                  return (
                    <GroupRow
                      key={g.key}
                      label={g.key}
                      labelSpan={2}
                      aggregateSpan={3}
                      aggregate={
                        <>
                          {g.items.length} return{g.items.length > 1 ? "s" : ""}
                          {total > PAGE_SIZE ? " on this page" : ""} ·{" "}
                          {formatPKR(sum)}
                        </>
                      }
                    >
                      {g.items.map(({ n, credit }) => (
                        <tr key={n.id} className={rowClass}>
                          <td className={`${tdClass} font-mono`} data-label="Return">
                            #{n.number}
                          </td>
                          <td
                            className={tdClass}
                            data-label={group === "cust" ? "Date" : "Customer"}
                          >
                            {group === "cust" ? (
                              <span className="font-mono text-ink-muted">
                                {n.date.toLocaleDateString("en-PK")}
                              </span>
                            ) : (
                              n.customer.name
                            )}
                          </td>
                          <td className={tdClass} data-label="Settled as">
                            <Badge
                              tone="neutral"
                            >
                              {n.refundMethod === "CASH_REFUND"
                                ? "Cash refund"
                                : "Account credit"}
                            </Badge>
                          </td>
                          <td className={`${tdClass} text-ink-muted`} data-label="Reason">
                            {n.reason ?? "—"}
                          </td>
                          <td className={`${tdNumClass} font-medium`} data-label="Credit">
                            {formatPKR(credit)}
                          </td>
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

      <Pagination
        basePath="/returns"
        page={page}
        pageSize={PAGE_SIZE}
        total={total}
        params={{ group: group === "cust" ? group : undefined }}
      />
    </div>
  );
}
