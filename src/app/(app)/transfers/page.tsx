import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { PRODUCT_BRAND, PRODUCT_UNIT } from "@/lib/products";
import { productLabel } from "@/lib/product-label";
import { formatQtyUnit, unitOf } from "@/lib/qty";
import { Button, EmptyState, PageHeader, Panel, Select, rowClass, tableClass, tdClass, thClass } from "@/components/ui";
import { Pagination, SearchBar } from "@/components/list-controls";
import type { Prisma } from "@/generated/prisma/client";

const PAGE_SIZE = 25;
const ITEMS_SHOWN = 3; // items listed per voucher before "Show N more"

// Stock transfers between locations (client C, 2026-11-30), newest first.
// Full history with pages, filters and the items moved on each voucher
// (client request 2026-12-08: "there is no history of what we transferred").
export default async function TransfersPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; from?: string; to?: string; location?: string; page?: string }>;
}) {
  await requirePage("transfers");
  const sp = await searchParams;
  const page = Math.max(1, parseInt(sp.page ?? "1", 10) || 1);

  const where: Prisma.StockTransferWhereInput = {};
  const and: Prisma.StockTransferWhereInput[] = [];
  if (sp.q?.trim()) {
    const q = sp.q.trim();
    // "#12" or "12" finds voucher 12; anything else matches a product on it or the note.
    // Only a bare number counts — parseInt("1.0mm") would be 1 and pull in voucher #1.
    const asNumber = /^#?\d+$/.test(q) ? parseInt(q.replace(/^#/, ""), 10) : NaN;
    and.push({
      OR: [
        ...(isNaN(asNumber) ? [] : [{ number: asNumber }]),
        { note: { contains: q, mode: "insensitive" } },
        {
          movements: {
            some: {
              product: {
                OR: [
                  { code: { contains: q, mode: "insensitive" } },
                  { name: { contains: q, mode: "insensitive" } },
                  { model: { contains: q, mode: "insensitive" } },
                  { size: { contains: q, mode: "insensitive" } },
                  { variant: { contains: q, mode: "insensitive" } },
                  { brand: { name: { contains: q, mode: "insensitive" } } },
                ],
              },
            },
          },
        },
      ],
    });
  }
  if (sp.location) and.push({ OR: [{ fromLocationId: sp.location }, { toLocationId: sp.location }] });
  if (sp.from || sp.to) {
    const createdAt: Prisma.DateTimeFilter = {};
    if (sp.from) createdAt.gte = new Date(sp.from);
    if (sp.to) {
      const end = new Date(sp.to);
      end.setHours(23, 59, 59, 999);
      createdAt.lte = end;
    }
    and.push({ createdAt });
  }
  if (and.length) where.AND = and;

  const [transfers, total, locations] = await Promise.all([
    prisma.stockTransfer.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { number: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        fromLocation: { select: { name: true } },
        toLocation: { select: { name: true } },
        // Each line is one out + one in; the "in" side names what moved.
        movements: {
          where: { qtyMilli: { gt: 0 } },
          orderBy: { product: { code: "asc" } },
          include: { product: { include: { ...PRODUCT_UNIT, ...PRODUCT_BRAND } }, color: { select: { name: true } } },
        },
      },
    }),
    prisma.stockTransfer.count({ where }),
    prisma.location.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  const filtered = Boolean(sp.q || sp.from || sp.to || sp.location);

  return (
    <div>
      <PageHeader
        title="Stock transfers"
        description="Every voucher of stock moved between your locations — e.g. warehouse to shop. Totals never change, only where the stock is."
        action={
          <Link href="/transfers/new">
            <Button>+ New transfer</Button>
          </Link>
        }
      />
      <Panel>
        <SearchBar action="/transfers" q={sp.q} from={sp.from} to={sp.to} withDates placeholder="Product, voucher # or note">
          <div>
            <label htmlFor="location" className="mb-1.5 block text-[13px] font-medium text-ink-muted">
              Location
            </label>
            <Select id="location" name="location" defaultValue={sp.location ?? ""} className="w-auto">
              <option value="">All</option>
              {locations.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </Select>
          </div>
        </SearchBar>
        {transfers.length === 0 ? (
          <EmptyState>{filtered ? "No transfers match." : "No transfers yet."}</EmptyState>
        ) : (
          <div className="tablewrap">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Voucher</th>
                  <th className={thClass}>Date</th>
                  <th className={thClass}>From → To</th>
                  <th className={thClass}>Items moved</th>
                  <th className={thClass}>By</th>
                  <th className={thClass}>Note</th>
                  <th className={thClass}>
                    <span className="sr-only">Open</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {transfers.map((t) => (
                  <tr key={t.id} className={`${rowClass} align-top`}>
                    <td className={`${tdClass} font-mono font-semibold text-ink`} data-label="Voucher">
                      #{t.number}
                    </td>
                    <td className={`${tdClass} font-mono text-ink-muted`} data-label="Date">
                      {t.createdAt.toLocaleDateString("en-PK")}
                    </td>
                    <td className={tdClass} data-label="From → To">
                      {t.fromLocation.name} → {t.toLocation.name}
                    </td>
                    <td className={tdClass} data-label="Items moved">
                      {/* Long vouchers made the list hard to scan (client, 2026-12-08): show the
                          first few, the rest behind "Show N more" (native <details>, no JS). */}
                      <ul className="space-y-0.5 text-[14px]">
                        {t.movements.slice(0, ITEMS_SHOWN).map((m) => (
                          <li key={m.id}>
                            {productLabel(m.product, m.color?.name)}
                            <span className="font-mono text-ink-muted"> · {formatQtyUnit(m.qtyMilli, unitOf(m.product))}</span>
                          </li>
                        ))}
                      </ul>
                      {t.movements.length > ITEMS_SHOWN && (
                        <details className="group mt-1 text-[14px]">
                          <summary className="cursor-pointer list-none font-medium text-accent hover:underline [&::-webkit-details-marker]:hidden">
                            <span className="group-open:hidden">
                              Show {t.movements.length - ITEMS_SHOWN} more item{t.movements.length - ITEMS_SHOWN === 1 ? "" : "s"}
                            </span>
                            <span className="hidden group-open:inline">Show less</span>
                          </summary>
                          <ul className="mt-0.5 space-y-0.5">
                            {t.movements.slice(ITEMS_SHOWN).map((m) => (
                              <li key={m.id}>
                                {productLabel(m.product, m.color?.name)}
                                <span className="font-mono text-ink-muted"> · {formatQtyUnit(m.qtyMilli, unitOf(m.product))}</span>
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </td>
                    <td className={`${tdClass} text-ink-muted`} data-label="By">
                      {t.username}
                    </td>
                    <td className={`${tdClass} text-ink-muted`} data-label="Note">
                      {t.note ?? "—"}
                    </td>
                    <td className={`${tdClass} text-right`} data-label="">
                      {/* A plain button: the bare "#9" link was easy to miss (client, 2026-12-08). */}
                      <Link href={`/transfers/${t.id}`} aria-label={`View or print transfer #${t.number}`}>
                        <Button variant="secondary" size="sm" type="button" className="whitespace-nowrap">
                          View / print
                        </Button>
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <Pagination
        basePath="/transfers"
        page={page}
        pageSize={PAGE_SIZE}
        total={total}
        params={{ q: sp.q, from: sp.from, to: sp.to, location: sp.location }}
      />
    </div>
  );
}
