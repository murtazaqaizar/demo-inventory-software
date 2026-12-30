import Link from "next/link";
import { requirePage } from "@/lib/guards";
import { prisma } from "@/lib/prisma";
import { can } from "@/lib/permissions";
import { dayEnd, dayStart } from "@/lib/dates";
import { formatPKR } from "@/lib/money";
import { EmptyState, Panel, PanelHeader, PageHeader, inputClass, rowClass, tableClass, tdClass, tdNumClass, thClass, thNumClass } from "@/components/ui";
import { billsWithUnknownRef, loadTallied, sinceStart, type TalliedOrder } from "@/lib/website/orders";
import { cashToCome, onlineAndCounter } from "@/lib/website/money";
import { DayCheckButton } from "../order-forms";
import { OnlineTabs, PAYMENT, WEB_STATUS, dayOf, when } from "../parts";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** One line of the tally. Cancelled orders and ones marked not needed are counted apart. */
function sum(rows: TalliedOrder[]) {
  const entered = rows.filter((r) => r.tally.state === "MATCH" || r.tally.state === "DIFF");
  const missing = rows.filter((r) => r.tally.state === "OPEN");
  const total = (list: TalliedOrder[]) => list.reduce((s, r) => s + r.order.totalPaisa, 0);
  return {
    orders: entered.length + missing.length,
    ordersPaisa: total(entered) + total(missing),
    entered: entered.length,
    missing: missing.length,
    missingPaisa: total(missing),
    closed: rows.length - entered.length - missing.length,
    diffPaisa: entered.reduce((s, r) => s + r.tally.billedPaisa - r.order.totalPaisa, 0),
  };
}

/** What a checked day looked like. If any of it moves, the check no longer covers the day. */
const markOf = (s: ReturnType<typeof sum>) => [s.orders, s.ordersPaisa, s.entered, s.diffPaisa, s.closed].join("|");

const signed = (paisa: number) => (paisa === 0 ? "—" : `${paisa > 0 ? "+" : "−"} ${formatPKR(Math.abs(paisa))}`);

function DayCheck({ day, mark, check, mayTally }: { day: string; mark: string; check?: { mark: string; by: string; at: Date }; mayTally: boolean }) {
  const same = check?.mark === mark;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {check && (
        <span className={`text-[13px] ${same ? "text-ok" : "text-warn"}`}>
          {same ? "Checked" : "Changed since it was checked"} by {check.by}, {when(check.at)}
        </span>
      )}
      {mayTally ? <DayCheckButton day={day} mark={mark} checked={same} /> : !check && "—"}
    </div>
  );
}

export default async function DailyTallyPage({ searchParams }: { searchParams: Promise<{ from?: string; to?: string }> }) {
  const user = await requirePage("onlineOrders");
  const sp = await searchParams;
  const today = dayOf(new Date());
  const to = DAY.test(sp.to ?? "") ? sp.to! : today;
  const from = DAY.test(sp.from ?? "") ? sp.from! : dayOf(new Date(dayStart(to).getTime() - 6 * 86_400_000));
  const seeSales = can(user.access, "reports");
  const mayTally = can(user.access, "onlineTally");
  const [rows, unknown, cash, sales, checks] = await Promise.all([
    loadTallied({ AND: [await sinceStart(), { placedAt: { gte: dayStart(from), lte: dayEnd(to) } }] }),
    billsWithUnknownRef(),
    cashToCome(),
    seeSales ? onlineAndCounter(dayStart(from), dayEnd(to)) : null,
    prisma.websiteDayCheck.findMany({ where: { day: { gte: from, lte: to } } }),
  ]);
  const days = [...Map.groupBy(rows, (r) => dayOf(r.order.placedAt))].sort(([a], [b]) => (a < b ? 1 : -1));
  const all = sum(rows);
  const checkOf = new Map(checks.map((c) => [c.day, c]));
  const line = (s: ReturnType<typeof sum>, bold = false) => (
    <>
      <td className={`${tdNumClass} ${bold ? "font-semibold" : ""}`} data-label="Website orders">
        {s.orders} <span className="text-[13px] text-ink-muted">{formatPKR(s.ordersPaisa)}</span>
      </td>
      <td className={tdNumClass} data-label="Entered">
        {s.entered}
      </td>
      <td className={`${tdNumClass} ${s.missing ? "text-warn" : ""}`} data-label="Not entered">
        {s.missing || "—"} {s.missing > 0 && <span className="text-[13px]">{formatPKR(s.missingPaisa)}</span>}
      </td>
      <td className={`${tdNumClass} ${s.diffPaisa ? "text-bad" : ""}`} data-label="Difference on bills">
        {signed(s.diffPaisa)}
      </td>
      <td className={tdNumClass} data-label="Cancelled or not needed">
        {s.closed || "—"}
      </td>
    </>
  );

  return (
    <div>
      <PageHeader title="Daily tally" description="Website orders of each day against the bills made for them, by the day the order was placed." action={<OnlineTabs current="tally" access={user.access} />} />
      <div className="flex flex-col gap-6">
        <Panel>
          <form className="flex flex-wrap items-end gap-2.5 border-b border-line px-4 py-4 md:px-6">
            <label className="text-[13px] font-medium text-ink-muted">
              From
              <input type="date" name="from" defaultValue={from} className={`${inputClass} mt-1.5 block w-auto font-mono`} />
            </label>
            <label className="text-[13px] font-medium text-ink-muted">
              To
              <input type="date" name="to" defaultValue={to} className={`${inputClass} mt-1.5 block w-auto font-mono`} />
            </label>
            <button type="submit" className="h-10 rounded-control bg-accent px-5 text-[15px] font-semibold text-white transition-colors duration-150 hover:bg-accent-hover">
              Show
            </button>
          </form>
          {days.length === 0 ? (
            <EmptyState>No website orders on these days.</EmptyState>
          ) : (
            <div className="tablewrap">
              <table className={tableClass}>
                <thead>
                  <tr>
                    <th className={thClass}>Day</th>
                    <th className={thNumClass}>Website orders</th>
                    <th className={thNumClass}>Entered</th>
                    <th className={thNumClass}>Not entered</th>
                    <th className={thNumClass}>Difference on bills</th>
                    <th className={thNumClass}>Cancelled or not needed</th>
                    <th className={thClass}>Checked</th>
                  </tr>
                </thead>
                <tbody>
                  {days.map(([day, list]) => (
                    <tr key={day} className={rowClass}>
                      <td className={tdClass} data-label="Day">
                        <Link href={`/online-orders?tab=all&from=${day}&to=${day}`} className="font-medium text-accent underline">
                          {dayStart(day).toLocaleDateString("en-PK", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Karachi" })}
                        </Link>
                      </td>
                      {line(sum(list))}
                      <td className={tdClass} data-label="Checked">
                        <DayCheck day={day} mark={markOf(sum(list))} check={checkOf.get(day)} mayTally={mayTally} />
                      </td>
                    </tr>
                  ))}
                  {days.length > 1 && (
                    <tr className="bg-surface-alt">
                      <td className={`${tdClass} font-semibold`} data-label="Day">
                        All {days.length} days
                      </td>
                      {line(all, true)}
                      <td className={tdClass} />
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        {unknown.length > 0 && (
          <Panel>
            <PanelHeader title="Bills with a website order number we don't have" />
            <p className="px-6 pt-4 text-ink-muted">The number may be typed wrong, or the order has not arrived yet.</p>
            <ul className="divide-y divide-line px-6 py-2">
              {unknown.map((b) => (
                <li key={b.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                  <span>
                    <Link href={can(user.access, "billing") ? `/billing/${b.id}/print` : "#"} className="font-mono font-medium text-accent underline">
                      #{b.number}
                    </Link>{" "}
                    {b.customer}
                  </span>
                  <span className="font-mono">{b.websiteRef}</span>
                </li>
              ))}
            </ul>
          </Panel>
        )}

        <Panel>
          <PanelHeader title="Cash still to receive" action={<span className="font-mono text-lg font-semibold">{formatPKR(cash.reduce((s, c) => s + c.owingPaisa, 0))}</span>} />
          {cash.length === 0 ? (
            <EmptyState>Every billed cash order is paid.</EmptyState>
          ) : (
            <div className="tablewrap">
              <table className={tableClass}>
                <thead>
                  <tr>
                    <th className={thClass}>Order</th>
                    <th className={thClass}>Customer</th>
                    <th className={thClass}>On the website</th>
                    <th className={thClass}>Bill</th>
                    <th className={thNumClass}>Still owed</th>
                  </tr>
                </thead>
                <tbody>
                  {cash.map((c) => (
                    <tr key={c.bill.id} className={rowClass}>
                      <td className={tdClass} data-label="Order">
                        <Link href={`/online-orders/${c.ref}`} className="font-mono font-medium text-accent underline">
                          {c.ref}
                        </Link>
                        <div className="text-[13px] text-ink-muted">{when(c.placedAt)}</div>
                      </td>
                      <td className={tdClass} data-label="Customer">
                        {c.customer}
                      </td>
                      <td className={tdClass} data-label="On the website">
                        {WEB_STATUS[c.status] ?? c.status}
                        <div className="text-[13px] text-ink-muted">{PAYMENT[c.payment] ?? c.payment}</div>
                      </td>
                      <td className={`${tdClass} font-mono`} data-label="Bill">
                        #{c.bill.number}
                      </td>
                      <td className={tdNumClass} data-label="Still owed">
                        {formatPKR(c.owingPaisa)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        {sales && (
          <Panel>
            <PanelHeader title="Online and counter sales" />
            <dl className="grid grid-cols-[1fr_auto_auto] gap-x-8 gap-y-2 p-6">
              {(["online", "counter"] as const).map((k) => (
                <div key={k} className="contents">
                  <dt>{k === "online" ? "Website orders" : "Shop counter"}</dt>
                  <dd className="text-right font-mono text-ink-muted">
                    {sales[k].bills} bill{sales[k].bills === 1 ? "" : "s"}
                  </dd>
                  <dd className="text-right font-mono font-semibold">{formatPKR(sales[k].paisa)}</dd>
                </div>
              ))}
            </dl>
            <p className="px-6 pb-5 text-[13px] text-ink-muted">Bills dated in the days above, after discount and before returns.</p>
          </Panel>
        )}
      </div>
    </div>
  );
}
