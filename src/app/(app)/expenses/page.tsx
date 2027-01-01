import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { formatPKR } from "@/lib/money";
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
import { Pagination } from "@/components/list-controls";
import { ExpenseForm } from "./expense-form";
import { getExpenseHeads } from "@/lib/expense-heads";
import { VoidExpense } from "./void-expense";

const PAGE_SIZE = 100;

export default async function ExpensesPage({
  searchParams,
}: {
  searchParams: Promise<{ group?: string; page?: string }>;
}) {
  const user = await requirePage("expenses");
  const canAdd = can(user.access, "expenseAdd");
  const canVoid = can(user.access, "expenseVoid");
  const canManageHeads = can(user.access, "expenseHeads");

  const sp = await searchParams;
  const group = sp.group === "cat" ? "cat" : "month";

  const [heads, accounts] = await Promise.all([
    getExpenseHeads(),
    prisma.moneyAccount.findMany({ where: { active: true }, orderBy: [{ kind: "asc" }, { createdAt: "asc" }] }),
  ]);

  // The totals cover every expense, not just the page being looked at.
  const [count, business, personal] = await Promise.all([
    prisma.expense.count(),
    prisma.expense.aggregate({ where: { voidedAt: null, personal: false }, _sum: { amountPaisa: true } }),
    prisma.expense.aggregate({ where: { voidedAt: null, personal: true }, _sum: { amountPaisa: true } }),
  ]);
  const total = business._sum.amountPaisa ?? 0;
  const personalTotal = personal._sum.amountPaisa ?? 0;
  const page = Math.min(Math.max(1, parseInt(sp.page ?? "1", 10) || 1), Math.max(1, Math.ceil(count / PAGE_SIZE)));
  const expenses = await prisma.expense.findMany({
    orderBy:
      group === "cat" ? [{ category: "asc" }, { date: "desc" }, { id: "desc" }] : [{ date: "desc" }, { id: "desc" }],
    skip: (page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
    include: { paidFrom: true },
  });
  // Voided expenses stay listed (struck through) but never count.
  // Personal (owner) money is listed here but is a drawing, not a cost.
  const live = (e: (typeof expenses)[number]) => (e.voidedAt ? 0 : e.amountPaisa);
  const HOW: Record<string, string> = { CHEQUE: "cheque", TRANSFER: "transfer", CARD: "card / ATM" };

  const rows = expenses.map((e) => ({
    e,
    key:
      group === "cat"
        ? e.category
        : e.date.toLocaleDateString("en-PK", { month: "long", year: "numeric" }),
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
        title="Expenses"
        description="Running costs — electricity, water, labour, transport, salaries — so profit reflects the full cost of the business."
      />

      {(canAdd || canManageHeads) && (
        <div className="mb-6">
          <ExpenseForm
            heads={heads}
            accounts={accounts.map((a) => ({ id: a.id, name: a.name, kind: a.kind }))}
            canAdd={canAdd}
            canManageHeads={canManageHeads}
          />
        </div>
      )}

      {expenses.length === 0 ? (
        <Panel>
          <EmptyState>No expenses recorded yet.</EmptyState>
        </Panel>
      ) : (
        <Panel>
          <div className="flex flex-wrap items-center gap-2.5 border-b border-line px-4 py-4 md:px-6">
            <GroupBySwitch
              basePath="/expenses"
              current={group}
              options={[
                { value: "month", label: "Month" },
                { value: "cat", label: "Category" },
              ]}
            />
          </div>

          <div className="tablewrap">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>{group === "cat" ? "Date" : "Category"}</th>
                  <th className={thClass}>Note</th>
                  <th className={thClass}>Paid from</th>
                  <th className={thNumClass}>Amount</th>
                  <th className={thNumClass}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {groups.map((g) => {
                  const sum = g.items.reduce((s, r) => s + live(r.e), 0);
                  return (
                    <GroupRow
                      key={g.key}
                      label={g.key}
                      labelSpan={1}
                      aggregateSpan={4}
                      aggregate={
                        <>
                          {g.items.length} item{g.items.length > 1 ? "s" : ""}
                          {count > PAGE_SIZE ? " on this page" : ""} ·{" "}
                          {formatPKR(sum)}
                        </>
                      }
                    >
                      {g.items.map(({ e }) => (
                        <tr key={e.id} className={`${rowClass} ${e.voidedAt ? "opacity-60" : ""}`}>
                          {/* Never repeat the grouping key in a column. */}
                          <td
                            className={`${tdClass} ${group === "cat" ? "font-mono text-ink-muted" : "font-medium"}`}
                            data-label={group === "cat" ? "Date" : "Category"}
                          >
                            {group === "cat" ? e.date.toLocaleDateString("en-PK") : e.category}
                            {e.personal && group !== "cat" && (
                              <span className="ml-2">
                                <Badge tone="amber">Not a business cost</Badge>
                              </span>
                            )}
                          </td>
                          <td className={`${tdClass} text-ink-muted`} data-label="Note">
                            {e.paidTo && <span className="block text-ink">To {e.paidTo}</span>}
                            {e.note ?? (e.paidTo ? null : "—")}
                            {e.voidedAt && (
                              <span className="mt-0.5 block text-[13px] font-medium text-bad">
                                Voided {e.voidedAt.toLocaleDateString("en-PK")}
                                {e.voidReason ? ` — ${e.voidReason}` : ""} · money returned
                              </span>
                            )}
                          </td>
                          <td className={`${tdClass} text-ink-muted`} data-label="Paid from">
                            {e.paidFrom?.name ?? "Cash"}
                            {e.payMethod && HOW[e.payMethod] && (
                              <span className="block text-[13px]">
                                {HOW[e.payMethod]}
                                {e.chequeNo ? ` #${e.chequeNo}` : ""}
                              </span>
                            )}
                          </td>
                          <td
                            className={`${tdNumClass} font-medium ${e.voidedAt ? "line-through" : ""}`}
                            data-label="Amount"
                          >
                            {formatPKR(e.amountPaisa)}
                          </td>
                          <td className={`${tdNumClass} whitespace-nowrap`} data-label="">
                            {canVoid && !e.voidedAt && <VoidExpense expenseId={e.id} />}
                          </td>
                        </tr>
                      ))}
                    </GroupRow>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td
                    className="border-t border-line-strong bg-surface-alt px-4 py-3 text-[13px] font-semibold uppercase tracking-[0.08em] text-ink-muted"
                    colSpan={3}
                  >
                    All business expenses (voided not counted)
                  </td>
                  <td className="border-t border-line-strong bg-surface-alt px-4 py-3 text-right font-mono font-semibold text-ink">
                    {formatPKR(total)}
                  </td>
                  <td className="border-t border-line-strong bg-surface-alt" />
                </tr>
                {personalTotal > 0 && (
                  <tr>
                    <td className="bg-surface-alt px-4 py-3 text-[13px] font-semibold uppercase tracking-[0.08em] text-ink-muted" colSpan={3}>
                      Personal (owner) — not counted in profit
                    </td>
                    <td className="bg-surface-alt px-4 py-3 text-right font-mono font-semibold text-ink-muted">{formatPKR(personalTotal)}</td>
                    <td className="bg-surface-alt" />
                  </tr>
                )}
              </tfoot>
            </table>
          </div>
        </Panel>
      )}

      <Pagination
        basePath="/expenses"
        page={page}
        pageSize={PAGE_SIZE}
        total={count}
        params={{ group: group === "cat" ? group : undefined }}
      />
    </div>
  );
}
