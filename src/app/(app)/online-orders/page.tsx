import Link from "next/link";
import { requirePage } from "@/lib/guards";
import { formatPKR } from "@/lib/money";
import { Badge, EmptyState, Panel, PageHeader, Select, rowClass, tableClass, tdClass, tdNumClass, thClass, thNumClass } from "@/components/ui";
import { Pagination, SearchBar } from "@/components/list-controls";
import { LIST_TABS, RECENT_DAYS, listOrders, type ListParams } from "@/lib/website/list";
import { getConnection } from "@/lib/website/sync";
import { LastUpdated } from "./last-updated";
import { RefreshButton } from "./order-forms";
import { FilterTabs, OnlineTabs, PAYMENT, TallyBadge, WEB_STATUS, when } from "./parts";

const PAGE_SIZE = 25;

export default async function OnlineOrdersPage({ searchParams }: { searchParams: Promise<ListParams> }) {
  const user = await requirePage("onlineOrders");
  const sp = await searchParams;
  const tab = LIST_TABS.find((t) => t.key === sp.tab) ?? LIST_TABS[0];
  const page = Math.max(1, parseInt(sp.page ?? "1", 10) || 1);
  const [connection, all] = await Promise.all([getConnection(), listOrders(sp)]);
  const rows = all.filter(tab.has);
  // The longest waiting first where there is work to do; the newest first elsewhere.
  if (tab.key === "open") rows.reverse();
  const filters = { q: sp.q, from: sp.from, to: sp.to, status: sp.status };
  const qs = (more: Record<string, string | undefined>) =>
    new URLSearchParams(Object.entries({ ...filters, ...more }).filter((e): e is [string, string] => !!e[1])).toString();

  return (
    <div>
      <PageHeader
        title="Online Orders"
        description="Orders from the website, and whether each one has a bill here. Bills and stock change only when you save a bill."
        action={<OnlineTabs current="orders" access={user.access} />}
      />

      <div className="mb-4 flex flex-wrap items-center gap-3 text-[15px]">
        {!connection?.enabled ? (
          <p className="text-warn">
            The website connection is off.{" "}
            {user.role === "OWNER" ? (
              <Link href="/online-orders/connection" className="underline">
                Set it up
              </Link>
            ) : (
              "Ask the owner to switch it on."
            )}
          </p>
        ) : (
          <>
            <RefreshButton />
            <LastUpdated initial={connection.lastOkAt ? when(connection.lastOkAt) : null} />
            {connection.lastError && <span className="text-bad">{connection.lastError}</span>}
          </>
        )}
      </div>

      <Panel>
        <SearchBar action="/online-orders" q={sp.q} from={sp.from} to={sp.to} withDates placeholder="Order no., name, phone or city">
          <input type="hidden" name="tab" value={tab.key} />
          <div>
            <label htmlFor="status" className="mb-1.5 block text-[13px] font-medium text-ink-muted">
              On the website
            </label>
            <Select id="status" name="status" defaultValue={sp.status ?? ""} className="w-auto">
              <option value="">Any status</option>
              {Object.entries(WEB_STATUS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </Select>
          </div>
        </SearchBar>
        <FilterTabs current={tab.key} tabs={LIST_TABS.map((t) => ({ key: t.key, label: t.label, count: all.filter(t.has).length, href: `/online-orders?${qs({ tab: t.key })}` }))} />
        {rows.length === 0 ? (
          <EmptyState>{!all.length ? "No website orders found." : tab.key === "open" ? "Every website order has a bill." : tab.key === "conflicts" ? "No conflicts." : "No orders here."}</EmptyState>
        ) : (
          <div className="tablewrap">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Order</th>
                  <th className={thClass}>Customer</th>
                  <th className={thClass}>On the website</th>
                  <th className={thClass}>In the software</th>
                  <th className={thNumClass}>Order total</th>
                  <th className={thNumClass}>Billed</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(({ order: o, bills, tally }) => (
                  <tr key={o.id} className={rowClass}>
                    <td className={tdClass} data-label="Order">
                      <Link href={`/online-orders/${o.ref}`} className="whitespace-nowrap font-mono font-medium text-accent underline">
                        {o.ref}
                      </Link>
                      <div className="text-[13px] text-ink-muted">{when(o.placedAt)}</div>
                    </td>
                    <td className={tdClass} data-label="Customer">
                      {o.customerName}
                      <div className="text-[13px] text-ink-muted">
                        {o.customerPhone && (
                          <>
                            <span className="font-mono">{o.customerPhone}</span> ·{" "}
                          </>
                        )}
                        {o.fulfilment === "PICKUP" ? "Pickup" : o.city}
                      </div>
                    </td>
                    <td className={tdClass} data-label="On the website">
                      <Badge tone={o.status === "CANCELLED" ? "red" : o.status === "COMPLETED" ? "green" : "neutral"}>{WEB_STATUS[o.status] ?? o.status}</Badge>
                      <div className="mt-1 text-[13px] text-ink-muted">{PAYMENT[o.payment] ?? o.payment}</div>
                    </td>
                    <td className={tdClass} data-label="In the software">
                      <TallyBadge tally={tally} />
                      {tally.conflicts.length > 0 && !tally.accepted && (
                        <div className="mt-1 max-w-[46ch] text-[13px] text-bad">
                          {tally.conflicts[0].text}
                          {tally.conflicts.length > 1 && ` +${tally.conflicts.length - 1} more`}
                        </div>
                      )}
                      {tally.state === "CLOSED" && <div className="mt-1 text-[13px] text-ink-muted">{o.closedReason ?? "Cancelled on the website"}</div>}
                    </td>
                    <td className={tdNumClass} data-label="Order total">
                      {formatPKR(o.totalPaisa)}
                    </td>
                    <td className={tdNumClass} data-label="Billed">
                      {tally.billedPaisa ? formatPKR(tally.billedPaisa) : "—"}
                      {bills.length > 0 && <div className="text-[13px] text-ink-muted">{bills.map((b) => `#${b.number}${b.status === "VOIDED" ? " (void)" : ""}`).join(", ")}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <Pagination basePath="/online-orders" page={page} pageSize={PAGE_SIZE} total={rows.length} params={{ ...filters, tab: tab.key }} />
      <p className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-ink-muted">
        <a href={`/api/online-orders/export?${qs({ tab: tab.key })}`} className="underline hover:text-ink">
          Download this list for Excel
        </a>
        {!sp.q && !sp.from && !sp.to && <span>Showing the last {RECENT_DAYS} days, and every older order still without a bill. Pick dates to see older ones.</span>}
      </p>
    </div>
  );
}
