import Link from "next/link";
import { requirePage } from "@/lib/guards";
import { MILLI, formatQty } from "@/lib/qty";
import { getBusinessSettings } from "@/lib/settings";
import { PrintButton } from "@/components/print-button";
import { EmptyState, PageHeader, Panel, rowClass, tableClass, tdClass, tdNumClass, thClass, thNumClass } from "@/components/ui";
import { loadTallied, sinceStart } from "@/lib/website/orders";
import { itemLabel, type OrderItem, type Slip } from "@/lib/website/tally";
import { OnlineTabs, PAYMENT, when } from "../parts";

/** What still has to go out: ordered, less what the website's DC slips already sent. */
function toSend(items: OrderItem[], slips: Slip[]) {
  const sent = new Map<string, number>();
  for (const s of slips) if (!s.cancelled) for (const i of s.items) sent.set(i.code, (sent.get(i.code) ?? 0) + i.qty);
  return items.flatMap((i) => {
    const gone = Math.min(i.qty, sent.get(i.code) ?? 0);
    sent.set(i.code, (sent.get(i.code) ?? 0) - gone);
    return i.qty > gone ? [{ ...i, qty: i.qty - gone }] : [];
  });
}

/** Confirmed website orders on paper: one list to collect the goods with, then one part for each order. */
export default async function PackPage({ searchParams }: { searchParams: Promise<{ ref?: string | string[] }> }) {
  const user = await requirePage("onlineOrders");
  const [sp, settings, rows] = await Promise.all([searchParams, getBusinessSettings(), sinceStart().then((s) => loadTallied({ AND: [s, { status: { in: ["CONFIRMED", "READY"] }, closedAt: null }] }))]);
  const all = rows.map(({ order }) => ({ order, items: toSend(order.items, order.slips) })).filter((r) => r.items.length).reverse();
  const asked = new Set([sp.ref ?? []].flat());
  const chosen = asked.size ? all.filter((r) => asked.has(r.order.ref)) : all;
  const pick = new Map<string, { item: OrderItem; qty: number; orders: number }>();
  for (const r of chosen) {
    for (const i of r.items) {
      const p = pick.get(i.code) ?? { item: i, qty: 0, orders: 0 };
      p.qty += i.qty;
      p.orders++;
      pick.set(i.code, p);
    }
  }
  const box = <span className="inline-block h-4 w-4 border border-ink align-middle" aria-hidden="true" />;
  return (
    <div>
      <div className="no-print">
        <PageHeader title="Orders to pack" description="Confirmed website orders whose goods have not gone out yet. Tick the ones to print." action={<OnlineTabs current="pack" access={user.access} />} />
      </div>
      {all.length === 0 ? (
        <Panel>
          <EmptyState>No confirmed order is waiting to be packed.</EmptyState>
        </Panel>
      ) : (
        <>
          <Panel pad className="no-print mb-6">
            <form className="flex flex-wrap items-center gap-x-5 gap-y-2.5 text-[15px]">
              {all.map(({ order }) => (
                <label key={order.ref} className="flex min-h-9 items-center gap-2">
                  <input type="checkbox" name="ref" value={order.ref} defaultChecked={chosen.some((c) => c.order.ref === order.ref)} className="h-4 w-4 accent-[var(--color-accent)]" />
                  <span className="font-mono">{order.ref}</span>
                  <span className="text-ink-muted">{order.fulfilment === "PICKUP" ? "Pickup" : order.city}</span>
                </label>
              ))}
              <button type="submit" className="h-9 rounded-control border border-line-strong bg-surface px-4 font-medium hover:bg-surface-alt">
                Show the ticked ones
              </button>
              <PrintButton label={`Print ${chosen.length} order${chosen.length === 1 ? "" : "s"}`} />
            </form>
          </Panel>

          <div className="print-sheet rounded-panel border border-line bg-surface p-6 text-[14px]">
            <div className="mb-4 flex items-baseline justify-between gap-4">
              <h2 className="text-lg font-semibold">Goods to collect</h2>
              <span className="text-ink-muted">
                {settings.name}, {when(new Date())}
              </span>
            </div>
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>
                    <span className="sr-only">Collected</span>
                  </th>
                  <th className={thClass}>Item</th>
                  <th className={thNumClass}>Orders</th>
                  <th className={thNumClass}>Pieces</th>
                </tr>
              </thead>
              <tbody>
                {[...pick.values()]
                  .sort((a, b) => itemLabel(a.item).localeCompare(itemLabel(b.item)))
                  .map((p) => (
                    <tr key={p.item.code} className={rowClass}>
                      <td className={tdClass}>{box}</td>
                      <td className={tdClass}>
                        <span className="font-medium">{itemLabel(p.item)}</span> <span className="text-ink-muted">{p.item.name}</span> <span className="font-mono text-[13px] text-ink-muted">{p.item.code}</span>
                      </td>
                      <td className={tdNumClass}>{p.orders}</td>
                      <td className={`${tdNumClass} font-semibold`}>{formatQty(p.qty * MILLI)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>

            {chosen.map(({ order: o, items }) => (
              <section key={o.ref} className="mt-8 break-inside-avoid border-t border-line-strong pt-4">
                <div className="flex flex-wrap justify-between gap-x-6 gap-y-1">
                  <div>
                    <Link href={`/online-orders/${o.ref}`} className="font-mono text-base font-semibold">
                      {o.ref}
                    </Link>
                    <div>
                      {o.customerName} {o.customerPhone && <span className="font-mono">{o.customerPhone}</span>}
                    </div>
                    <div>{o.fulfilment === "PICKUP" ? "Collects from the shop" : [o.address, o.city].filter(Boolean).join(", ")}</div>
                  </div>
                  <div className="text-right">
                    <div>{when(o.placedAt)}</div>
                    <div>{PAYMENT[o.payment] ?? o.payment}</div>
                  </div>
                </div>
                {o.note && <p className="mt-2">Customer note: {o.note}</p>}
                <ul className="mt-3">
                  {items.map((i, n) => (
                    <li key={n} className="flex items-center gap-3 border-b border-line py-1.5">
                      {box}
                      <span className="min-w-0 flex-1">
                        {itemLabel(i)} <span className="text-ink-muted">{i.name}</span>
                      </span>
                      <span className="font-mono font-semibold">{i.qty}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
