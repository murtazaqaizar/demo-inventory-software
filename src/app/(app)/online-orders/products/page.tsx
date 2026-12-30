import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { formatPKR } from "@/lib/money";
import { MILLI, formatQty } from "@/lib/qty";
import { PRODUCT_INCLUDE } from "@/lib/products";
import { productLabel } from "@/lib/product-label";
import { colorsOf } from "@/lib/variants";
import { EmptyState, Panel, PageHeader, rowClass, tableClass, tdClass, tdNumClass, thClass, thNumClass } from "@/components/ui";
import { Pagination, SearchBar } from "@/components/list-controls";
import { waitingByProduct, websiteStock } from "@/lib/website/orders";
import { getConnection } from "@/lib/website/connection";
import { planStock } from "@/lib/website/stock-copy";
import { itemLabel, suggestProducts } from "@/lib/website/tally";
import { CopyStockButton, MatchTable, RefreshButton, RemoveMatch, type MatchRow } from "../order-forms";
import { FilterTabs, OnlineTabs, when } from "../parts";

const PAGE_SIZE = 50;

export default async function WebsiteProductsPage({ searchParams }: { searchParams: Promise<{ tab?: string; q?: string; page?: string }> }) {
  const user = await requirePage("onlineOrders");
  if (!can(user.access, "onlineMatch")) redirect("/online-orders");
  const seeCost = can(user.access, "costs");
  const sp = await searchParams;
  const page = Math.max(1, parseInt(sp.page ?? "1", 10) || 1);

  const [connection, web, ours, waiting] = await Promise.all([
    getConnection(),
    prisma.websiteProduct.findMany({ orderBy: { code: "asc" } }),
    prisma.product.findMany({ include: PRODUCT_INCLUDE, orderBy: { code: "asc" } }),
    waitingByProduct(),
  ]);
  const plan = user.role === "OWNER" && connection?.enabled && connection.sendStock ? await planStock(connection) : null;
  const byId = new Map(ours.map((p) => [p.id, p]));
  const active = ours.filter((p) => p.active);
  const stock = await websiteStock([...new Set(web.flatMap((w) => w.productId ?? []))], connection?.stockLocationId ?? null);

  const words = (sp.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const found = web.filter((w) => {
    const p = w.productId ? byId.get(w.productId) : null;
    const hay = `${w.code} ${w.brand} ${w.model} ${w.name} ${p ? `${p.code} ${productLabel(p)}` : ""}`.toLowerCase();
    return words.every((x) => hay.includes(x));
  });

  const unmatched = found.filter((w) => !w.productId && w.isOnline);
  const suggestions = suggestProducts(unmatched, active);
  // Sure ones first, then guesses, then those with nothing.
  const rank = (code: string) => (suggestions.get(code)?.sure ? 0 : suggestions.has(code) ? 1 : 2);
  unmatched.sort((a, b) => rank(a.code) - rank(b.code) || a.code.localeCompare(b.code));

  const matched = found.flatMap((w) => {
    const p = w.productId ? byId.get(w.productId) : undefined;
    if (!p) return [];
    // The website takes stock when an order is placed; the software when it is billed.
    // So orders with no bill yet are taken off before comparing.
    const free = (stock.get(p.id) ?? 0) - (waiting.get(p.id) ?? 0);
    return [{ w, p, stock: stock.get(p.id) ?? 0, waiting: waiting.get(p.id) ?? 0, free }];
  });
  const online = matched.filter((m) => m.w.isOnline && m.w.counted);
  const keep = connection?.sendStock ? connection.keepForCounter : 0;
  const wanted = (free: number) => Math.max(0, Math.floor(free / MILLI) - keep);
  const sellingNone = online.filter((m) => m.w.stockQty > 0 && m.free <= 0);
  const different = online.filter((m) => m.w.stockQty !== wanted(m.free));
  const belowCost = seeCost ? matched.filter((m) => m.w.isOnline && m.w.pricePaisa != null && m.p.latestCostPaisa > 0 && m.w.pricePaisa < m.p.latestCostPaisa) : [];

  const tabs = [
    { key: "unmatched", label: "Not matched", count: unmatched.length },
    { key: "none", label: "Selling with no stock", count: sellingNone.length },
    { key: "stock", label: "Stock differs", count: different.length },
    ...(seeCost ? [{ key: "cost", label: "Below cost", count: belowCost.length }] : []),
    { key: "matched", label: "Matched", count: matched.length },
  ];
  const tab = tabs.find((t) => t.key === sp.tab)?.key ?? "unmatched";
  const list = tab === "none" ? sellingNone : tab === "stock" ? different : tab === "cost" ? belowCost : matched;
  const cut = <T,>(rows: T[]) => rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const total = tab === "unmatched" ? unmatched.length : list.length;

  const matchRows: MatchRow[] = cut(unmatched).map((w) => {
    const s = suggestions.get(w.code);
    return { code: w.code, title: itemLabel(w), name: w.name, suggestion: s ? { ...s, label: productLabel(byId.get(s.productId)!) } : null };
  });

  return (
    <div>
      <PageHeader
        title="Website products and stock"
        description="Which product here each website product is, and whether the stock agrees. Stock here never changes from this page."
        action={<OnlineTabs current="products" access={user.access} />}
      />
      <div className="mb-4 flex flex-wrap items-center gap-3 text-[15px]">
        {connection?.enabled && <RefreshButton products label="Read products again" />}
        {plan && plan.counts.length > 0 && <CopyStockButton count={plan.counts.length} />}
        <span className="text-ink-muted">{connection?.productsAt ? `Website products as of ${when(connection.productsAt)}` : "Website products not read yet"}</span>
        {keep > 0 && <span className="text-ink-muted">{keep} of each kept for the counter</span>}
        {user.role === "OWNER" && connection?.enabled && !connection.sendStock && (
          <Link href="/online-orders/connection" className="text-accent underline">
            Send stock counts to the website
          </Link>
        )}
      </div>
      <Panel>
        <SearchBar action="/online-orders/products" q={sp.q} placeholder="Code, brand, model or name">
          <input type="hidden" name="tab" value={tab} />
        </SearchBar>
        <FilterTabs current={tab} tabs={tabs.map((t) => ({ ...t, href: `/online-orders/products?${new URLSearchParams({ tab: t.key, ...(sp.q ? { q: sp.q } : {}) })}` }))} />
        {total === 0 ? (
          <EmptyState>{web.length === 0 ? "No website products yet. They arrive with the first orders." : "Nothing here."}</EmptyState>
        ) : tab === "unmatched" ? (
          <MatchTable
            key={matchRows.map((r) => r.code).join()}
            rows={matchRows}
            allSure={unmatched.flatMap((w) => (suggestions.get(w.code)?.sure ? [{ code: w.code, productId: suggestions.get(w.code)!.productId }] : []))}
            products={active.map((p) => ({ id: p.id, code: p.code, name: p.name, size: p.size, variant: p.variant, model: p.model, brand: p.brand, colors: colorsOf(p) }))}
          />
        ) : (
          <div className="tablewrap">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>On the website</th>
                  <th className={thClass}>Here</th>
                  {tab === "cost" ? (
                    <>
                      <th className={thNumClass}>Website price</th>
                      <th className={thNumClass}>Latest cost</th>
                    </>
                  ) : (
                    <>
                      <th className={thNumClass}>Website stock</th>
                      <th className={thNumClass}>Stock here</th>
                      <th className={thNumClass}>In orders with no bill</th>
                      <th className={thNumClass}>Website is over by</th>
                    </>
                  )}
                  {tab === "matched" && <th className={thClass} />}
                </tr>
              </thead>
              <tbody>
                {cut(list).map(({ w, p, ...m }) => {
                  const over = (w.stockQty - wanted(m.free)) * MILLI;
                  return (
                    <tr key={w.code} className={rowClass}>
                      <td className={tdClass} data-label="On the website">
                        {itemLabel(w)}
                        <div className="text-[13px] text-ink-muted">
                          <span className="font-mono">{w.code}</span> · {w.name}
                          {!w.isOnline && " · hidden"}
                        </div>
                      </td>
                      <td className={tdClass} data-label="Here">
                        {productLabel(p)}
                        <div className="font-mono text-[13px] text-ink-muted">{p.code}</div>
                      </td>
                      {tab === "cost" ? (
                        <>
                          <td className={`${tdNumClass} text-bad`} data-label="Website price">
                            {formatPKR(w.pricePaisa!)}
                          </td>
                          <td className={tdNumClass} data-label="Latest cost">
                            {formatPKR(p.latestCostPaisa)}
                          </td>
                        </>
                      ) : (
                        <>
                          <td className={tdNumClass} data-label="Website stock">
                            {w.counted ? w.stockQty : "Not counted"}
                          </td>
                          <td className={tdNumClass} data-label="Stock here">
                            {formatQty(m.stock)}
                          </td>
                          <td className={tdNumClass} data-label="In orders with no bill">
                            {m.waiting ? formatQty(m.waiting) : "—"}
                          </td>
                          <td className={`${tdNumClass} ${over > 0 && w.counted ? "text-bad" : ""}`} data-label="Website is over by">
                            {over === 0 || !w.counted ? "—" : over > 0 ? formatQty(over) : `−${formatQty(-over)}`}
                          </td>
                        </>
                      )}
                      {tab === "matched" && (
                        <td className={`${tdClass} text-right`} data-label="Change">
                          <RemoveMatch code={w.code} />
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <Pagination basePath="/online-orders/products" page={page} pageSize={PAGE_SIZE} total={total} params={{ tab, q: sp.q }} />
    </div>
  );
}
