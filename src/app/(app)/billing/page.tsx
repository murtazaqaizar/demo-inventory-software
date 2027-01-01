import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { dayEnd, dayStart, isToday } from "@/lib/dates";
import { formatPKR } from "@/lib/money";
import { docTotal, getLaterPaidByInvoice, sumPaid, PAYMENTS_WITH_CHEQUE } from "@/lib/receivables";
import {
  Badge,
  Button,
  EmptyState,
  GroupBySwitch,
  GroupRow,
  Panel,
  PageHeader,
  RowMenu,
  rowClass,
  tableClass,
  tdClass,
  tdNumClass,
  thClass,
  thNumClass,
} from "@/components/ui";
import { SearchBar, Pagination } from "@/components/list-controls";
import { VoidButton } from "./void-button";
import { outsideCostTotal } from "@/lib/outside-cost";
import type { Prisma } from "@/generated/prisma/client";
import { can } from "@/lib/permissions";

const PAGE_SIZE = 25;

export default async function BillingPage({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string;
    from?: string;
    to?: string;
    page?: string;
    group?: string;
  }>;
}) {
  const user = await requirePage("billing");
  const sp = await searchParams;
  const page = Math.max(1, parseInt(sp.page ?? "1", 10) || 1);
  // Group-by is a user control; date is the default and matches the sort order.
  const group = sp.group === "cust" ? "cust" : "date";

  const where: Prisma.InvoiceWhereInput = {};
  if (sp.q) {
    const asNumber = parseInt(sp.q, 10);
    where.OR = [
      { customer: { name: { contains: sp.q, mode: "insensitive" } } },
      // An old bill can be found by the number on its paper copy.
      { oldBillNo: { contains: sp.q.trim(), mode: "insensitive" } },
      { websiteRef: { contains: sp.q.trim(), mode: "insensitive" } },
      // A phone number is too big to be a bill number, and the database refuses it.
      ...(isNaN(asNumber) || Math.abs(asNumber) >= 2 ** 31 ? [] : [{ number: asNumber }]),
    ];
  }
  if (sp.from || sp.to) {
    where.date = {};
    if (sp.from) where.date.gte = dayStart(sp.from);
    if (sp.to) where.date.lte = dayEnd(sp.to);
  }

  const [invoices, total] = await Promise.all([
    prisma.invoice.findMany({
      where,
      // Grouping by customer needs the rows clustered by customer first,
      // otherwise a customer would appear under several group headers. The bill
      // number settles ties: bills of one date would otherwise repeat on one page
      // and be missing from another.
      orderBy:
        group === "cust"
          ? [{ customer: { name: "asc" } }, { customerId: "asc" }, { date: "desc" }, { number: "desc" }]
          : [{ date: "desc" }, { number: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: { customer: true, items: true, payments: PAYMENTS_WITH_CHEQUE },
    }),
    prisma.invoice.count({ where }),
  ]);

  const canOldBill = can(user.access, "oldBills");
  const canMake = can(user.access, "billMake");
  const canEdit = can(user.access, "billEdit");
  const canVoid = can(user.access, "billVoid");
  const canReissue = can(user.access, "billReissue");
  // Money paid on the customer's account after billing, applied oldest bill first.
  const laterPaid = await getLaterPaidByInvoice(invoices.map((i) => i.customerId));

  // Decorate once so the group aggregates and the rows agree.
  const rows = invoices.map((inv) => {
    const totalPaisa = docTotal(inv);
    const paid = sumPaid(inv.payments) + (laterPaid.get(inv.id) ?? 0);
    const voided = inv.status === "VOIDED";
    // A record-only old bill is a copy for reference: it charges nobody.
    const record = inv.status === "RECORD";
    return {
      inv,
      totalPaisa,
      owing: voided || record ? 0 : totalPaisa - paid,
      voided,
      record,
      key: group === "cust" ? inv.customer.name : inv.date.toLocaleDateString("en-PK"),
    };
  });

  // Preserve insertion order — the query already clustered the rows.
  const groups = rows.reduce<{ key: string; items: typeof rows }[]>((acc, r) => {
    const last = acc[acc.length - 1];
    if (last && last.key === r.key) last.items.push(r);
    else acc.push({ key: r.key, items: [r] });
    return acc;
  }, []);

  return (
    <div>
      <PageHeader
        title="Billing"
        description="Every bill is saved here. Search by customer, bill number or old bill number."
        action={
          <div className="flex flex-wrap gap-2.5">
            {canOldBill && (
              <>
                <Link href="/billing/import">
                  <Button variant="secondary">Import old bills</Button>
                </Link>
                <Link href="/billing/new?old=1">
                  <Button variant="secondary">+ Old bill</Button>
                </Link>
              </>
            )}
            {canMake && (
              <Link href="/billing/new">
                <Button>+ New bill</Button>
              </Link>
            )}
          </div>
        }
      />

      {invoices.length === 0 ? (
        <Panel>
          <SearchBar
            action="/billing"
            q={sp.q}
            from={sp.from}
            to={sp.to}
            withDates
            placeholder="Customer name, bill # or old bill #"
          />
          <EmptyState>No bills match. Try clearing the search.</EmptyState>
        </Panel>
      ) : (
        <>
          <Panel>
            <SearchBar
              action="/billing"
              q={sp.q}
              from={sp.from}
              to={sp.to}
              withDates
              placeholder="Customer name, bill # or old bill #"
            >
              <GroupBySwitch
                basePath="/billing"
                current={group}
                params={{ q: sp.q, from: sp.from, to: sp.to }}
                options={[
                  { value: "date", label: "Date" },
                  { value: "cust", label: "Customer" },
                ]}
              />
            </SearchBar>

            <div className="tablewrap">
              <table className={tableClass}>
                <thead>
                  <tr>
                    <th className={thClass}>Bill</th>
                    <th className={thClass}>{group === "cust" ? "Date" : "Customer"}</th>
                    <th className={thClass}>Paid / Owing</th>
                    <th className={thNumClass}>Total</th>
                    <th className={thClass} />
                  </tr>
                </thead>
                <tbody>
                  {groups.map((g) => {
                    const sum = g.items.reduce(
                      (s, r) => s + (r.voided || r.record ? 0 : r.totalPaisa),
                      0,
                    );
                    const owed = g.items.reduce((s, r) => s + r.owing, 0);
                    return (
                      <GroupRow
                        key={g.key}
                        label={g.key}
                        labelSpan={2}
                        aggregateSpan={3}
                        aggregate={
                          <>
                            {g.items.length} bill{g.items.length > 1 ? "s" : ""}
                            {total > PAGE_SIZE ? " on this page" : ""} ·{" "}
                            {formatPKR(sum)}
                            {owed > 0 && (
                              <span className="text-warn"> · {formatPKR(owed)} owing</span>
                            )}
                          </>
                        }
                      >
                        {g.items.map(({ inv, totalPaisa, owing, voided, record }) => {
                          // Changing an old bill takes the Old bills switch as well.
                          const changeable = !voided && (!inv.isOld || canOldBill);
                          const today = isToday(inv.createdAt);
                          return (
                          <tr key={inv.id} className={`${rowClass} ${voided ? "opacity-55" : ""}`}>
                            <td className={`${tdClass} font-mono`} data-label="Bill">
                              #{inv.number}
                              {inv.isOld && (
                                <span className="ml-2 font-sans">
                                  <Badge tone="neutral">OLD{inv.oldBillNo ? ` ${inv.oldBillNo}` : ""}</Badge>
                                </span>
                              )}
                              {inv.websiteRef && (
                                <span className="ml-2 font-sans">
                                  <Badge tone="neutral">{inv.websiteRef}</Badge>
                                </span>
                              )}
                            </td>
                            <td className={tdClass} data-label={group === "cust" ? "Date" : "Customer"}>
                              {group === "cust" ? (
                                <span className="font-mono text-ink-muted">
                                  {inv.date.toLocaleDateString("en-PK")}
                                </span>
                              ) : (
                                inv.customer.name
                              )}
                            </td>
                            <td className={tdClass} data-label="Paid / Owing">
                              {voided ? (
                                <Badge tone="red">
                                  Voided{inv.voidReason ? ` — ${inv.voidReason}` : ""}
                                </Badge>
                              ) : record ? (
                                <Badge tone="neutral">Record only</Badge>
                              ) : owing > 0 ? (
                                <Badge tone="amber">{formatPKR(owing)} owing</Badge>
                              ) : (
                                <Badge tone="green">Paid</Badge>
                              )}
                            </td>
                            <td className={`${tdNumClass} font-medium`} data-label="Total">
                              <span className={voided ? "line-through" : ""}>
                                {formatPKR(totalPaisa)}
                              </span>
                            </td>
                            <td className={`${tdClass} text-right`} data-label="Actions">
                              <RowMenu>
                                <Link href={`/billing/${inv.id}/print`}>Print invoice</Link>
                                <Link href={`/billing/${inv.id}/challan`}>Print challan</Link>
                                {/* Edited on the day it was entered; after that it is re-issued. */}
                                {changeable && canEdit && today && (
                                  <Link href={`/billing/${inv.id}/edit`}>Edit bill</Link>
                                )}
                                {changeable && canReissue && !today && (
                                  <Link href={`/billing/${inv.id}/reissue`}>Re-issue bill</Link>
                                )}
                                {changeable && canVoid && (
                                  <VoidButton invoiceId={inv.id} number={inv.number} paidLaterPaisa={laterPaid.get(inv.id) ?? 0} outsidePaidPaisa={outsideCostTotal(inv.items)} />
                                )}
                              </RowMenu>
                            </td>
                          </tr>
                          );
                        })}
                      </GroupRow>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Panel>

          <Pagination
            basePath="/billing"
            page={page}
            pageSize={PAGE_SIZE}
            total={total}
            params={{ q: sp.q, from: sp.from, to: sp.to, group: sp.group }}
          />
        </>
      )}
    </div>
  );
}
