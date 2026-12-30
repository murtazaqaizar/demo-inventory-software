import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { formatPKR } from "@/lib/money";
import { formatQty, formatQtyUnit, unitOf } from "@/lib/qty";
import { PRODUCT_INCLUDE } from "@/lib/products";
import { productLabel } from "@/lib/product-label";
import { Badge, Button, Panel, PanelHeader, PageHeader, rowClass, tableClass, tdClass, tdNumClass, thClass, thNumClass } from "@/components/ui";
import { loadMatches, loadTallied, unlinkedBillsNear } from "@/lib/website/orders";
import { getConnection } from "@/lib/website/sync";
import { billTotalOf, billedByGroup, dcLabel, itemLabel, suggestBills } from "@/lib/website/tally";
import { AcceptDifference, CloseOrder, LinkBillButton, LinkByNumber, SimpleButton, TallyNote, UnlinkButton } from "../order-forms";
import { PAYMENT, TallyBadge, WEB_STATUS, when } from "../parts";

export default async function OnlineOrderPage({ params }: { params: Promise<{ ref: string }> }) {
  const user = await requirePage("onlineOrders");
  const { ref } = await params;
  const [row] = await loadTallied({ ref: decodeURIComponent(ref).toUpperCase() });
  if (!row) notFound();
  const { order: o, bills, tally } = row;
  const mayTally = can(user.access, "onlineTally");
  const mayBill = mayTally && can(user.access, "billing") && can(user.access, "billMake");
  const live = bills.filter((b) => b.status !== "VOIDED");

  const [connection, matches, history, nearby] = await Promise.all([
    getConnection(),
    loadMatches(o.items.map((i) => i.code)),
    prisma.auditLog.findMany({ where: { entity: "WebsiteOrder", entityId: o.ref }, orderBy: { createdAt: "desc" }, take: 50 }),
    mayTally && !live.length && o.status !== "CANCELLED" ? unlinkedBillsNear(o.placedAt) : [],
  ]);
  const products = new Map(
    (await prisma.product.findMany({ where: { id: { in: [...matches.values()].map((m) => m.productId) } }, include: PRODUCT_INCLUDE })).map((p) => [p.id, p])
  );
  const { groups } = billedByGroup(o.items, bills, matches);
  const leftToBill = groups.some((g) => g.billedMilli < g.orderedMilli);
  const suggested = suggestBills(o, nearby, matches);
  const slips = o.slips.filter((s) => !s.cancelled);

  return (
    <div>
      <PageHeader
        title={o.ref}
        description={`Placed ${when(o.placedAt)}`}
        action={
          <div className="flex flex-wrap items-center gap-2.5">
            {connection?.url && (
              <a href={`${connection.url}/admin/orders/${encodeURIComponent(o.ref)}`} target="_blank" rel="noopener noreferrer">
                <Button variant="secondary">Open on the website</Button>
              </a>
            )}
            <Link href="/online-orders">
              <Button variant="secondary">All online orders</Button>
            </Link>
            {can(user.access, "quotations") && !live.length && o.status !== "CANCELLED" && (
              <Link href={`/quotations/new?order=${o.ref}`}>
                <Button variant="secondary">Make a quotation</Button>
              </Link>
            )}
            {mayBill && leftToBill && o.status !== "CANCELLED" && !o.closedAt && (
              <Link href={`/online-orders/${o.ref}/bill`}>
                <Button>{live.length ? "Bill the rest" : "Make the bill"}</Button>
              </Link>
            )}
          </div>
        }
      />

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-6">
          <Panel>
            <PanelHeader title="Tally" action={<TallyBadge tally={tally} />} />
            <div className="flex flex-col items-start gap-4 p-6">
              {tally.conflicts.length > 0 && (
                <ul className="flex w-full flex-col gap-2">
                  {tally.conflicts.map((c) => (
                    <li key={c.text} className="flex flex-wrap gap-x-2.5 gap-y-1">
                      <Badge tone={tally.accepted ? "neutral" : "red"}>{c.kind}</Badge>
                      <span className="min-w-0 flex-1 basis-60">{c.text}</span>
                    </li>
                  ))}
                </ul>
              )}
              {tally.accepted && (
                <div className="flex flex-wrap items-center gap-3 text-ink-muted">
                  <span>
                    Accepted by {o.acceptedBy}
                    {o.acceptedAt && `, ${when(o.acceptedAt)}`}: {o.acceptedReason}
                  </span>
                  {user.role === "OWNER" && <SimpleButton kind="undoAccept" orderRef={o.ref} />}
                </div>
              )}
              {!tally.accepted && o.acceptedMark && tally.conflicts.length > 0 && <p className="text-warn">A difference was accepted before, but something changed since.</p>}
              {tally.notes.length > 0 && (
                <ul className="flex w-full flex-col gap-2">
                  {tally.notes.map((c) => (
                    <li key={c.text} className="flex flex-wrap gap-x-2.5 gap-y-1">
                      <Badge tone="amber">{c.kind}</Badge>
                      <span className="min-w-0 flex-1 basis-60">{c.text}</span>
                    </li>
                  ))}
                </ul>
              )}
              {tally.state === "CLOSED" && (
                <div className="flex flex-wrap items-center gap-3">
                  <span>
                    {o.closedReason ? `Not needed: ${o.closedReason} (${o.closedBy}${o.closedAt ? `, ${when(o.closedAt)}` : ""})` : "Cancelled on the website, so it needs no bill."}
                  </span>
                  {o.closedAt && mayTally && <SimpleButton kind="reopen" orderRef={o.ref} />}
                </div>
              )}
              {!tally.conflicts.length && tally.state === "MATCH" && <p>The bill has the same items, prices and total as the website order.</p>}
              {!tally.conflicts.length && tally.state === "OPEN" && <p>No bill yet. Make one from this order, or link one you already made.</p>}
              {user.role === "OWNER" && tally.state !== "OPEN" && tally.conflicts.length > 0 && !tally.accepted && <AcceptDifference orderRef={o.ref} mark={tally.mark} />}
              {mayTally && tally.state === "OPEN" && <CloseOrder orderRef={o.ref} />}
            </div>
          </Panel>

          <Panel>
            <PanelHeader title="Items" />
            <div className="tablewrap">
              <table className={tableClass}>
                <thead>
                  <tr>
                    <th className={thClass}>On the website</th>
                    <th className={thClass}>Here</th>
                    <th className={thNumClass}>In stock</th>
                    <th className={thNumClass}>Ordered</th>
                    <th className={thNumClass}>Billed</th>
                    <th className={thNumClass}>Price</th>
                  </tr>
                </thead>
                <tbody>
                  {o.items.map((i, n) => {
                    const match = matches.get(i.code);
                    const p = match && products.get(match.productId);
                    const g = groups.find((x) => x.items.includes(i))!;
                    return (
                      <tr key={n} className={rowClass}>
                        <td className={tdClass} data-label="On the website">
                          {itemLabel(i)}
                          <div className="text-[13px] text-ink-muted">
                            <span className="font-mono">{i.code}</span> · {i.name}
                          </div>
                        </td>
                        <td className={tdClass} data-label="Here">
                          {p ? productLabel(p) : <span className="text-warn">Not matched to a product</span>}
                        </td>
                        <td className={tdNumClass} data-label="In stock">
                          {match && p ? formatQtyUnit(match.stockMilli, unitOf(p)) : "—"}
                        </td>
                        <td className={tdNumClass} data-label="Ordered">
                          {i.qty}
                        </td>
                        <td className={tdNumClass} data-label="Billed">
                          {/* Two website items can be one product here: their billed quantity is shared. */}
                          {formatQty(g.billedMilli)}
                          {g.items.length > 1 && <span className="text-[13px] text-ink-muted"> of {formatQty(g.orderedMilli)} together</span>}
                        </td>
                        <td className={tdNumClass} data-label="Price">
                          {formatPKR(i.unitPricePaisa)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <dl className="ml-auto grid max-w-sm grid-cols-[1fr_auto] gap-x-6 gap-y-1 px-6 py-4 text-[15px]">
              <dt className="text-ink-muted">Items</dt>
              <dd className="text-right font-mono">{formatPKR(o.subtotalPaisa)}</dd>
              {o.discountPaisa > 0 && (
                <>
                  <dt className="text-ink-muted">Discount</dt>
                  <dd className="text-right font-mono">−{formatPKR(o.discountPaisa)}</dd>
                </>
              )}
              <dt className="text-ink-muted">Delivery</dt>
              <dd className="text-right font-mono">{o.shippingPaisa ? formatPKR(o.shippingPaisa) : "Free"}</dd>
              <dt className="font-semibold">Order total</dt>
              <dd className="text-right font-mono font-semibold">{formatPKR(o.totalPaisa)}</dd>
              {o.paidPaisa > 0 && (
                <>
                  <dt className="text-ink-muted">Received on the website</dt>
                  <dd className="text-right font-mono">{formatPKR(o.paidPaisa)}</dd>
                </>
              )}
              {o.refundedPaisa > 0 && (
                <>
                  <dt className="text-ink-muted">Given back</dt>
                  <dd className="text-right font-mono">{formatPKR(o.refundedPaisa)}</dd>
                </>
              )}
            </dl>
          </Panel>

          <Panel>
            <PanelHeader title="Bills" />
            <div className="flex flex-col gap-5 p-6">
              {bills.length > 0 && (
                <ul className="divide-y divide-line">
                  {bills.map((b) => (
                    <li key={b.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0">
                      <div>
                        {can(user.access, "billing") ? (
                          <Link href={`/billing/${b.id}/print`} className="font-mono font-medium text-accent underline">
                            #{b.number}
                          </Link>
                        ) : (
                          <span className="font-mono font-medium">#{b.number}</span>
                        )}{" "}
                        {b.customerName}
                        <div className="text-[13px] text-ink-muted">
                          {b.date.toLocaleDateString("en-PK", { timeZone: "Asia/Karachi" })}
                          {b.status === "VOIDED" && ` · Voided${b.voidReason ? `: ${b.voidReason}` : ""}`}
                        </div>
                      </div>
                      <div className="flex items-center gap-3">
                        <span className={`font-mono ${b.status === "VOIDED" ? "line-through" : ""}`}>{formatPKR(billTotalOf(b))}</span>
                        {mayTally && <UnlinkButton orderRef={o.ref} invoiceId={b.id} number={b.number} />}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {suggested.length > 0 && (
                <div>
                  <h3 className="mb-2 text-[13px] font-semibold text-ink-muted">These bills may be this order</h3>
                  <ul className="divide-y divide-line">
                    {suggested.map(({ bill: b, why }) => (
                      <li key={b.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                        <div>
                          <span className="font-mono font-medium">#{b.number}</span> {b.customerName}
                          <div className="text-[13px] text-ink-muted">
                            {formatPKR(billTotalOf(b))} · {why.join(", ")}
                          </div>
                        </div>
                        <LinkBillButton orderRef={o.ref} number={b.number} />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {mayTally ? <LinkByNumber orderRef={o.ref} /> : !bills.length && <p className="text-ink-muted">No bill is linked.</p>}
            </div>
          </Panel>

          {history.length > 0 && (
            <Panel>
              <PanelHeader title="History" />
              <ol className="flex flex-col gap-2.5 p-6">
                {history.map((h) => (
                  <li key={h.id}>
                    {h.summary}
                    <div className="text-[13px] text-ink-muted">
                      {when(h.createdAt)} · {h.username}
                    </div>
                  </li>
                ))}
              </ol>
            </Panel>
          )}
        </div>

        <aside className="grid content-start gap-6 md:grid-cols-2 xl:grid-cols-1">
          <Panel>
            <PanelHeader title="Customer" />
            <div className="flex flex-col gap-1 p-6 text-[15px]">
              <span className="font-medium">{o.customerName}</span>
              {o.customerPhone ? <span className="font-mono">{o.customerPhone}</span> : <span className="text-ink-muted">The website hides customer details from this software.</span>}
              {o.fulfilment === "PICKUP" ? (
                <span>Collects from the shop</span>
              ) : (
                <span>
                  {o.address && `${o.address}, `}
                  {o.city}
                </span>
              )}
              {o.note && (
                <p className="mt-2 rounded-control bg-warn-soft p-3">
                  <span className="font-medium">Customer note:</span> {o.note}
                </p>
              )}
            </div>
          </Panel>
          <Panel>
            <PanelHeader title="On the website" />
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 p-6 text-[15px]">
              <dt className="text-ink-muted">Status</dt>
              <dd>{WEB_STATUS[o.status] ?? o.status}</dd>
              <dt className="text-ink-muted">Payment</dt>
              <dd>{PAYMENT[o.payment] ?? o.payment}</dd>
              {(o.courier || o.tracking) && (
                <>
                  <dt className="text-ink-muted">Courier</dt>
                  <dd>
                    {o.courier} <span className="font-mono">{o.tracking}</span>
                  </dd>
                </>
              )}
              <dt className="text-ink-muted">DC slips</dt>
              <dd>
                {slips.length
                  ? slips.map((s) => (
                      <div key={s.number}>
                        <span className="font-mono">{dcLabel(s.number)}</span>, {s.items.reduce((t, i) => t + i.qty, 0)} pcs, {when(new Date(s.madeAt))}
                      </div>
                    ))
                  : "None"}
              </dd>
              <dt className="text-ink-muted">Changed</dt>
              <dd>{when(o.websiteUpdatedAt)}</dd>
            </dl>
          </Panel>
          {(mayTally || o.tallyNote) && (
            <Panel>
              <PanelHeader title="Tally note" />
              <div className="p-6">{mayTally ? <TallyNote orderRef={o.ref} initial={o.tallyNote} /> : <p>{o.tallyNote}</p>}</div>
            </Panel>
          )}
        </aside>
      </div>
    </div>
  );
}
