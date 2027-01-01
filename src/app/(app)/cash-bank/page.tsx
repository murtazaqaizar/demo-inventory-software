import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { getAccountBalances } from "@/lib/money-accounts";
import { formatPKR } from "@/lib/money";
import {
  EmptyState,
  Panel,
  PanelHeader,
  PageHeader,
  Rail,
  RailBlock,
  RailStat,
  rowClass,
  tableClass,
  tdClass,
  tdNumClass,
  thClass,
  thNumClass,
} from "@/components/ui";
import { CashForms } from "./cash-forms";
import { AccountsPanel } from "./accounts-panel";
import { SearchBar, Pagination } from "@/components/list-controls";
import { dayEnd, dayStart } from "@/lib/dates";
import type { Prisma } from "@/generated/prisma/client";

const PAGE_SIZE = 50;

const typeLabel: Record<string, string> = {
  SALE_RECEIPT: "Sale receipt",
  CUSTOMER_PAYMENT: "Customer payment",
  SUPPLIER_PAYMENT: "Supplier payment",
  EXPENSE: "Expense",
  DRAWING: "Owner drawing",
  CHEQUE_CLEAR: "Cheque cleared",
  TRANSFER: "Transfer",
  ADJUST: "Adjustment",
  REFUND: "Refund",
  VOID_REVERSAL: "Bill voided",
  PURCHASE_PAYMENT: "Purchase paid",
};

// The full statement: every movement, newest first, filterable by account,
// dates and note, in pages. With one account picked it shows the running
// balance after each line, like a bank statement.
export default async function CashBankPage({
  searchParams,
}: {
  searchParams: Promise<{ account?: string; q?: string; from?: string; to?: string; page?: string }>;
}) {
  const user = await requirePage("cashBank");
  const canMove = can(user.access, "cashMove");
  const canAdjust = can(user.access, "cashAdjust");
  const sp = await searchParams;
  const page = Math.max(1, parseInt(sp.page ?? "1", 10) || 1);

  const accounts = await getAccountBalances();
  const account = accounts.find((a) => a.id === sp.account);

  const where: Prisma.MoneyMovementWhereInput = {};
  if (account) where.accountId = account.id;
  if (sp.q?.trim()) where.note = { contains: sp.q.trim(), mode: "insensitive" };
  if (sp.from || sp.to) {
    where.date = {};
    if (sp.from) where.date.gte = dayStart(sp.from);
    if (sp.to) where.date.lte = dayEnd(sp.to);
  }
  // Same order everywhere below, so the running balance lines up with the rows.
  const orderBy: Prisma.MoneyMovementOrderByWithRelationInput[] = [{ date: "desc" }, { id: "desc" }];
  const skip = (page - 1) * PAGE_SIZE;

  const [movements, total] = await Promise.all([
    prisma.moneyMovement.findMany({ where, orderBy, skip, take: PAGE_SIZE, include: { account: true } }),
    prisma.moneyMovement.count({ where }),
  ]);

  // Running balance (one account, no note search): the balance at the end of
  // the period, less every newer movement shown before each row.
  let balances: Map<string, number> | null = null;
  if (account && !sp.q?.trim()) {
    const [closing, newer] = await Promise.all([
      prisma.moneyMovement.aggregate({
        where: { accountId: account.id, ...(sp.to ? { date: { lte: dayEnd(sp.to) } } : {}) },
        _sum: { amountPaisa: true },
      }),
      skip > 0
        ? prisma.moneyMovement.aggregate({ where, orderBy, take: skip, _sum: { amountPaisa: true } })
        : Promise.resolve({ _sum: { amountPaisa: 0 } }),
    ]);
    let bal = (closing._sum.amountPaisa ?? 0) - (newer._sum.amountPaisa ?? 0);
    balances = new Map();
    for (const m of movements) {
      balances.set(m.id, bal);
      bal -= m.amountPaisa;
    }
  }

  const belowZero = accounts.filter((a) => a.balancePaisa < 0);
  const combined = accounts.reduce((s, a) => s + a.balancePaisa, 0);

  return (
    <div>
      <PageHeader
        title="Cash & Bank"
        description="Cash in hand and each bank or wallet account tracked separately. Record owner withdrawals, transfers and opening balances."
      />

      <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
        <div className="min-w-0 flex-1">
          {belowZero.length > 0 && (
            <Panel className="mb-6 border-bad/30 bg-bad-soft p-4">
              <p className="text-[15px] font-semibold text-bad">
                {belowZero.map((a) => `${a.name} is at −${formatPKR(-a.balancePaisa)}`).join(", ")}
              </p>
              <p className="mt-1 text-[15px] text-ink">
                An account can&apos;t hold less than nothing. Money that came in was not entered, or was entered in
                another account. Check its statement below.
              </p>
            </Panel>
          )}

          <div className="mb-6">
            <AccountsPanel accounts={accounts} canEdit={canAdjust} />
          </div>

          {(canMove || canAdjust) && (
            <div className="mb-6">
              <CashForms
                accounts={accounts.filter((a) => a.active).map((a) => ({ id: a.id, name: a.name, kind: a.kind }))}
                canMove={canMove}
                canAdjust={canAdjust}
              />
            </div>
          )}

          <Panel>
            <PanelHeader title={account ? `${account.name} statement` : "Money movements"} />
            <SearchBar
              action="/cash-bank"
              q={sp.q}
              from={sp.from}
              to={sp.to}
              placeholder="Search notes, e.g. a bill number or expense"
              withDates
            >
              <div>
                <label htmlFor="account" className="mb-1.5 block text-[13px] font-medium text-ink-muted">
                  Account
                </label>
                <select
                  id="account"
                  name="account"
                  defaultValue={account?.id ?? ""}
                  className="h-10 rounded-control border border-line-strong bg-surface px-3 text-[15px] text-ink"
                >
                  <option value="">All accounts</option>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </div>
            </SearchBar>
            {movements.length === 0 ? (
              <EmptyState>{sp.q || sp.from || sp.to || account ? "Nothing matches." : "No movements yet."}</EmptyState>
            ) : (
              <div className="tablewrap">
                <table className={tableClass}>
                  <thead>
                    <tr>
                      <th className={thClass}>Date</th>
                      <th className={thClass}>Account</th>
                      <th className={thClass}>Type</th>
                      <th className={thClass}>Note</th>
                      <th className={thNumClass}>Amount</th>
                      {balances && <th className={thNumClass}>Balance</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {movements.map((m) => (
                      <tr key={m.id} className={rowClass}>
                        <td
                          className={`${tdClass} font-mono text-ink-muted`}
                          data-label="Date"
                        >
                          {m.date.toLocaleDateString("en-PK")}
                        </td>
                        <td className={tdClass} data-label="Account">
                          {m.account.name}
                        </td>
                        <td className={`${tdClass} text-ink-muted`} data-label="Type">
                          {typeLabel[m.type] ?? m.type}
                        </td>
                        <td className={`${tdClass} text-ink-muted`} data-label="Note">
                          {m.note ?? "—"}
                        </td>
                        <td
                          data-label="Amount"
                          className={`${tdNumClass} font-medium ${
                            m.amountPaisa < 0 ? "text-bad" : "text-ok"
                          }`}
                        >
                          {m.amountPaisa < 0 ? "−" : "+"}
                          {formatPKR(Math.abs(m.amountPaisa))}
                        </td>
                        {balances && (
                          <td className={`${tdNumClass} font-mono`} data-label="Balance">
                            {formatPKR(balances.get(m.id) ?? 0)}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <Pagination
              basePath="/cash-bank"
              page={page}
              pageSize={PAGE_SIZE}
              total={total}
              params={{ account: account?.id, q: sp.q, from: sp.from, to: sp.to }}
            />
          </Panel>
        </div>

        <Rail>
          <RailBlock title="Balances">
            {accounts.filter((a) => a.active || a.balancePaisa !== 0).map((a) => (
              <RailStat key={a.id} label={a.name} value={formatPKR(a.balancePaisa)} />
            ))}
            {accounts.length > 1 && (
              <RailStat label="Combined" value={formatPKR(combined)} />
            )}
          </RailBlock>
        </Rail>
      </div>
    </div>
  );
}
