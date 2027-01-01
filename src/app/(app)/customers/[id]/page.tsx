import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { docTitle } from "@/lib/doc-title";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { formatPKR } from "@/lib/money";
import { getAccountOptions } from "@/lib/money-accounts";
import { buildStatement } from "@/lib/statement";
import { ReversePayment } from "../customer-forms";
import { getBusinessSettings } from "@/lib/settings";
import { drawsTextHeader } from "@/lib/letterhead";
import { PrintSheet } from "@/components/print-sheet";
import {
  Badge,
  Button,
  Input,
  Label,
  PageHeader,
  Panel,
  Rail,
  RailBlock,
  RailStat,
} from "@/components/ui";
import { PrintButton } from "@/components/print-button";
import { WhatsAppButton } from "@/components/whatsapp-button";
import { billAgeDays, paymentCounts } from "@/lib/receivables";
import { AdvanceBillRow, LinkedBillRow, ReceivePayment } from "./payment-panel";
import { billsOwingBeforeAdvance } from "@/lib/customer-payments";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const c = await prisma.customer.findUnique({ where: { id }, select: { name: true } });
  return docTitle("Statement", "", c);
}

export default async function CustomerStatementPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string; to?: string; voided?: string }>;
}) {
  const user = await requirePage("customers");
  const canPay = can(user.access, "customerPay");
  const canReverse = can(user.access, "customerReverse");
  const { id } = await params;
  const { from, to, voided } = await searchParams;
  // The user's choice: voided bills are left off the statement unless ticked.
  const showVoided = voided === "1";

  const settings = await getBusinessSettings();

  const statement = await buildStatement(id, { from, to, showVoided });
  if (!statement) notFound();
  const { customer, opening, rows: withBalance, closing: running, bills, fromDate, toDate, voidedCount } = statement;
  const showVoidedHref = `/customers/${id}?${new URLSearchParams({
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    voided: "1",
  })}`;
  const { totalBilled, returnsTotal, totalReceived, outstanding } = statement.totals;

  const periodLabel =
    fromDate || toDate
      ? `${fromDate ? fromDate.toLocaleDateString("en-PK") : "start"} – ${
          toDate ? toDate.toLocaleDateString("en-PK") : "today"
        }`
      : "All transactions";

  // Bills a payment can be received against, oldest first (client request 2026-12-08).
  const openBills = bills
    .filter((b) => b.owing > 0)
    .sort((a, b) => a.date.getTime() - b.date.getTime() || a.number - b.number)
    .map((b) => ({ id: b.id, number: b.number, date: b.date.toLocaleDateString("en-PK"), owingPaisa: b.owing }));
  // Bills an advance can be put against: what each owes before any advance is
  // applied, so a bill the advance has quietly settled is still offered.
  const activeBills = await billsOwingBeforeAdvance(prisma, id);
  const activeIds = new Set(activeBills.map((b) => b.id));
  const linkableBills = activeBills
    .filter((b) => b.owingPaisa > 0)
    .map((b) => ({ id: b.id, number: b.number, date: b.date.toLocaleDateString("en-PK"), owingPaisa: b.owingPaisa }));
  // Payments that still count (not reversed, cheque not bounced), newest first.
  const countedPayments = statement.payments.filter(paymentCounts).reverse();
  const oldestOwing = bills.filter((b) => b.owing > 0).at(-1);
  const oldestOwingDays = oldestOwing ? billAgeDays(oldestOwing.date) : null;

  return (
    <div>
      <PageHeader
        title={customer.name}
        description={[customer.phone, periodLabel].filter(Boolean).join(" · ")}
        action={
          <div className="no-print flex flex-wrap gap-2.5">
            {can(user.access, "customerEdit") && (
              <Link href={`/customers/${customer.id}/edit`}>
                <Button variant="secondary">Edit customer</Button>
              </Link>
            )}
            <PrintButton label="Print / PDF" />
          </div>
        }
      />

      <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
        <div className="min-w-0 flex-1">
          <div className="no-print mb-4">
            <Panel>
              <form method="get" className="flex flex-wrap items-end gap-2.5 px-4 py-4 md:px-6">
                <div>
                  <Label htmlFor="from">From</Label>
                  <Input id="from" type="date" name="from" defaultValue={from ?? ""} className="w-auto font-mono" />
                </div>
                <div>
                  <Label htmlFor="to">To</Label>
                  <Input id="to" type="date" name="to" defaultValue={to ?? ""} className="w-auto font-mono" />
                </div>
                <label className="flex h-10 items-center gap-2 text-sm text-ink-muted">
                  <input type="checkbox" name="voided" value="1" defaultChecked={showVoided} />
                  Show voided bills
                </label>
                <Button type="submit" variant="secondary">Filter</Button>
                <Link href={`/customers/${customer.id}`}>
                  <Button type="button" variant="quiet">Clear</Button>
                </Link>
              </form>
            </Panel>
          </div>

      <PrintSheet settings={settings} documentDate={new Date()}>
        <div className="flex items-start justify-between border-b border-line-strong pb-4">
          {drawsTextHeader(settings) ? (
            <div>
              <h1 className="text-xl font-bold">{settings.name}</h1>
              <p className="text-xs text-ink-muted">{settings.phone}</p>
            </div>
          ) : (
            // The letterhead already carries the shop name; printing it twice
            // looks like a mistake. The spacer keeps the layout.
            <div />
          )}
          <div className="text-right">
            <p className="text-lg font-semibold">LEDGER</p>
            <p className="text-sm">{customer.name}</p>
            {customer.phone && <p className="text-xs text-ink-muted">{customer.phone}</p>}
          </div>
        </div>

        {/* Bills for this customer */}
        <h2 className="mt-6 text-sm font-semibold text-ink">Bills</h2>
        {bills.length === 0 ? (
          <p className="mt-1 text-sm text-ink-muted">No bills yet.</p>
        ) : (
          <table className="rtable mt-2 w-full text-[15px]">
            <thead>
              <tr className="border-b border-line-strong text-left text-ink-muted">
                <th className="h-11 py-2.5">Bill</th>
                <th className="h-11 py-2.5">Date</th>
                <th className="h-11 py-2.5 text-right font-mono">Total</th>
                <th className="h-11 py-2.5 text-right font-mono">Paid</th>
                <th className="h-11 py-2.5 text-right font-mono">Owing</th>
              </tr>
            </thead>
            <tbody>
              {bills.map((b) => (
                <tr key={b.id} className="border-b border-line">
                  <td className="h-11 py-2.5" data-label="Bill">
                    <Link href={`/billing/${b.id}/print`} className="text-ink-muted underline hover:text-ink">
                      #{b.number}
                    </Link>
                  </td>
                  <td className="h-11 py-2.5 text-ink-muted" data-label="Date">{b.date.toLocaleDateString("en-PK")}</td>
                  <td className="h-11 py-2.5 text-right font-mono" data-label="Total">{formatPKR(b.total)}</td>
                  <td className="h-11 py-2.5 text-right font-mono text-ink-muted" data-label="Paid">{formatPKR(b.paid)}</td>
                  <td className="h-11 py-2.5 text-right font-mono" data-label="Owing">
                    {b.owing > 0 ? (
                      <span className="font-medium text-warn">{formatPKR(b.owing)}</span>
                    ) : (
                      <Badge tone="green">Paid</Badge>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {/* Running statement (every bill, payment and return in order) */}
        <div className="mt-6 flex items-baseline justify-between">
          <h2 className="text-sm font-semibold text-ink">Running statement</h2>
          <span className="text-xs text-ink-muted">{periodLabel}</span>
        </div>
        {!showVoided && voidedCount > 0 && (
          <p className="no-print mt-1 text-xs text-ink-muted">
            {voidedCount} voided bill{voidedCount === 1 ? "" : "s"} hidden ·{" "}
            <Link href={showVoidedHref} className="underline hover:text-ink">
              Show
            </Link>
          </p>
        )}
        <table className="rtable mt-2 w-full text-[15px]">
          <thead>
            <tr className="border-b border-line-strong text-left text-ink-muted">
              <th className="h-11 py-2.5">Date</th>
              <th className="h-11 py-2.5">Detail</th>
              <th className="h-11 py-2.5 text-right font-mono">Bill</th>
              <th className="h-11 py-2.5 text-right font-mono">Paid</th>
              <th className="h-11 py-2.5 text-right font-mono">Balance</th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-line text-ink-muted">
              <td className="h-11 py-2.5">—</td>
              <td className="h-11 py-2.5">Opening balance</td>
              <td className="h-11 py-2.5 text-right font-mono">—</td>
              <td className="h-11 py-2.5 text-right font-mono">—</td>
              <td className="h-11 py-2.5 text-right font-mono">{formatPKR(opening)}</td>
            </tr>
            {withBalance.map((r, i) => (
              <tr key={i} className={`border-b border-line ${r.voided ? "text-ink-muted" : ""}`}>
                <td className="h-11 py-2.5 text-ink-muted" data-label="Date">{r.date.toLocaleDateString("en-PK")}</td>
                <td className="h-11 py-2.5" data-label="Detail">
                  {r.billId ? (
                    <Link href={`/billing/${r.billId}/print`} className={`underline hover:text-ink ${r.voided ? "line-through" : ""}`}>
                      {r.kind}
                    </Link>
                  ) : (
                    r.kind
                  )}
                  {r.note && (
                    <span className={`ml-2 text-xs ${r.voided || r.note.includes("bounced") ? "text-bad" : "text-ink-muted"}`}>
                      {r.note}
                    </span>
                  )}
                  {canReverse && r.paymentId && (
                    <span className="ml-2">
                      <ReversePayment paymentId={r.paymentId} label={`${r.kind} of ${formatPKR(r.credit)}`} />
                    </span>
                  )}
                </td>
                <td className="h-11 py-2.5 text-right font-mono" data-label="Bill">{r.debit ? formatPKR(r.debit) : "—"}</td>
                <td className="h-11 py-2.5 text-right font-mono" data-label="Paid">{r.credit ? formatPKR(r.credit) : "—"}</td>
                <td className="h-11 py-2.5 text-right font-mono" data-label="Balance">{formatPKR(r.balance)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-line-strong font-semibold">
              <td className="h-11 py-2.5" colSpan={4}>
                Closing balance
              </td>
              <td className="h-11 py-2.5 text-right font-mono">{formatPKR(running)}</td>
            </tr>
          </tfoot>
        </table>
      </PrintSheet>

          {countedPayments.length > 0 && (
            <div className="no-print mt-6">
              <Panel>
                <div className="px-4 py-4 md:px-6">
                  <h2 className="text-sm font-semibold text-ink">Payments received</h2>
                  <p className="mt-0.5 text-[13px] text-ink-muted">
                    Which bills each payment was received against. Money not against a bill is an advance and settles the oldest bills.
                  </p>
                  <ul className="mt-3 divide-y divide-line">
                    {countedPayments.map((p) => {
                      // A voided bill, or one moved to another customer, lets go of the money.
                      const onBills = p.allocations.filter((a) => activeIds.has(a.invoiceId));
                      const released = p.allocations.filter((a) => !activeIds.has(a.invoiceId));
                      const linked = onBills.reduce((s, a) => s + a.amountPaisa, 0);
                      const isCash = p.method === "CASH" || p.method === "ONLINE";
                      return (
                        <li key={p.id} className="py-3 text-[15px]">
                          <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <span>
                              {p.date.toLocaleDateString("en-PK")} · {p.method.toLowerCase()}
                              {p.account && p.method === "ONLINE" && <span className="text-ink-muted"> into {p.account.name}</span>}
                              {p.cheque?.number && <span className="text-ink-muted"> #{p.cheque.number}</span>}
                              {p.note && p.note !== "Payment received" && <span className="text-ink-muted"> · {p.note}</span>}
                            </span>
                            <span className="font-mono font-medium">{formatPKR(p.amountPaisa)}</span>
                          </div>
                          <ul className="mt-1 space-y-1 pl-3 text-[14px]">
                            {released.map((a) => (
                              <li key={a.id} className="text-ink-muted">
                                Bill #{a.invoice.number} no longer counts here (voided or moved). Its {formatPKR(a.amountPaisa)} is advance again.
                              </li>
                            ))}
                            {onBills.map((a) => (
                              <li key={a.id}>
                                <LinkedBillRow
                                  allocationId={a.id}
                                  billNo={a.invoice.number}
                                  amountPaisa={a.amountPaisa}
                                  canRemove={canPay}
                                  canReduce={canReverse && isCash}
                                  reduceNote={
                                    !isCash
                                      ? "A cheque can't be split. Keep it as advance, or reverse the whole payment."
                                      : !canReverse
                                        ? "Reducing a payment needs the Reverse payments permission."
                                        : "Reduce reverses this payment and records it again today without this bill."
                                  }
                                />
                              </li>
                            ))}
                            {p.amountPaisa > linked && (
                              <li>
                                <AdvanceBillRow canLink={canPay} paymentId={p.id} advancePaisa={p.amountPaisa - linked} bills={linkableBills} />
                              </li>
                            )}
                          </ul>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </Panel>
            </div>
          )}
        </div>

        {/* The rail earns its place here: the one figure that matters, and the
            action you came to take. */}
        <Rail>
          <RailBlock title={outstanding < 0 ? "Advance" : "Outstanding"}>
            <p className="font-mono text-[30px] font-semibold leading-tight tracking-[-0.01em] text-ink">
              {formatPKR(Math.abs(outstanding))}
            </p>
            {outstanding < 0 && (
              <p className="mt-1 text-[13px] text-ink-muted">
                Paid more than billed — this credit will settle their next bills.
              </p>
            )}
            {oldestOwingDays !== null && outstanding > 0 && (
              <p className="mt-1 text-[13px] text-warn">
                Oldest unpaid bill {oldestOwingDays} days
              </p>
            )}
            <div className="mt-4 flex flex-col gap-2">
              <WhatsAppButton
                phone={customer.phone}
                text={`Assalam-o-Alaikum ${customer.name}, your account statement from ${settings.name}. Closing balance: ${formatPKR(running)}. JazakAllah.`}
              />
            </div>
          </RailBlock>

          {!customer.isCashCustomer && canPay && (
            <RailBlock title="Receive payment">
              <ReceivePayment customerId={customer.id} bills={openBills} accounts={await getAccountOptions()} />
            </RailBlock>
          )}

          <RailBlock title="Account">
            <RailStat label="Opening balance" value={formatPKR(customer.openingBalancePaisa)} />
            <RailStat label="Total billed" value={formatPKR(totalBilled)} />
            <RailStat label="Received" value={formatPKR(totalReceived + returnsTotal)} />
            {customer.creditLimitPaisa > 0 && (
              <RailStat
                label="Credit limit"
                value={formatPKR(customer.creditLimitPaisa)}
                note={outstanding > customer.creditLimitPaisa ? "over limit" : undefined}
                tone={outstanding > customer.creditLimitPaisa ? "bad" : "ink"}
              />
            )}
            {customer.phone && <RailStat label="Phone" value={customer.phone} />}
          </RailBlock>

          <Link
            href="/customers"
            className="no-print text-[13px] font-medium text-accent hover:underline"
          >
            ← Back to customers
          </Link>
        </Rail>
      </div>
    </div>
  );
}
