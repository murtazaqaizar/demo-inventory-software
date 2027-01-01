import Link from "next/link";
import { Fragment } from "react";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { getColorStockMap, getLocationStockMap, getStockMap } from "@/lib/stock";
import { locStockKey } from "@/lib/locations";
import { colorsOf, stockKey } from "@/lib/variants";
import { formatPKR } from "@/lib/money";
import { PRODUCT_BRAND, listCategories, listLocations } from "@/lib/products";
import { productDetails } from "@/lib/product-label";
import { formatQty, formatQtyUnit, unitOf, unitShort, type Unit } from "@/lib/qty";
import {
  Badge,
  Button,
  EmptyState,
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
import { Swatch } from "@/components/color-select";
import { DeleteButton } from "@/components/delete-button";
import { StockAdjuster } from "./stock-adjuster";
import { deleteProduct } from "./actions";
import type { Prisma } from "@/generated/prisma/client";

const PAGE_SIZE = 30;
const NO_CATEGORY = "none";

export default async function ProductsPage({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string;
    page?: string;
    low?: string;
    category?: string;
    color?: string;
    brand?: string;
    location?: string;
  }>;
}) {
  const user = await requirePage("products");
  // Cost columns: the owner, or staff with "See cost prices & profit".
  const seeCost = can(user.access, "costs");
  const seeLedger = can(user.access, "stockLedger");
  // The switches inside Products / Stock.
  const canEdit = can(user.access, "productEdit");
  const canStock = can(user.access, "productStock");
  const canDelete = can(user.access, "productDelete");
  const canImport = can(user.access, "productImport");
  const hasMenu = seeLedger || canEdit || canDelete;
  const sp = await searchParams;
  const page = Math.max(1, parseInt(sp.page ?? "1", 10) || 1);

  const where: Prisma.ProductWhereInput = { active: true };
  if (sp.q) {
    where.OR = [
      { name: { contains: sp.q, mode: "insensitive" } },
      { code: { contains: sp.q, mode: "insensitive" } },
      { size: { contains: sp.q, mode: "insensitive" } },
      { variant: { contains: sp.q, mode: "insensitive" } },
      { model: { contains: sp.q, mode: "insensitive" } },
      { specification: { contains: sp.q, mode: "insensitive" } },
      { brand: { name: { contains: sp.q, mode: "insensitive" } } },
      { colors: { some: { color: { name: { contains: sp.q, mode: "insensitive" } } } } },
      { category: { name: { contains: sp.q, mode: "insensitive" } } },
    ];
  }
  // ?category=<id> filters to one category; ?category=none = products without one.
  if (sp.category === NO_CATEGORY) where.categoryId = null;
  else if (sp.category) where.categoryId = sp.category;
  // ?color=<id> shows only products that come in that color, and only that color's row.
  if (sp.color) where.colors = { some: { colorId: sp.color } };
  // ?brand=<id> shows only that brand's products.
  if (sp.brand) where.brandId = sp.brand;
  // ?location=<id> (client C): products that have had stock there, showing that
  // location's quantity instead of the total.
  if (sp.location) where.movements = { some: { locationId: sp.location } };

  const [categories, usedColors, usedBrands, products, total, locations] = await Promise.all([
    listCategories(),
    // Color chips: only colors some product actually comes in.
    prisma.color.findMany({ where: { variants: { some: {} } }, orderBy: { name: "asc" }, select: { id: true, name: true, hex: true } }),
    // Brand chips: only brands some active product actually carries.
    prisma.brand.findMany({ where: { products: { some: { active: true } } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    prisma.product.findMany({
      where,
      include: { category: { select: { name: true, unit: true } }, ...PRODUCT_BRAND, colors: { select: { color: { select: { id: true, name: true, hex: true } } } } },
      orderBy: { code: "asc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
    prisma.product.count({ where }),
    listLocations(),
  ]);
  const ids = products.map((p) => p.id);
  // Several locations (client C): stock per location too, for the breakdown line
  // and the location filter. One location = the page works exactly as before.
  const multi = locations.length > 1;
  const [stock, colorStock, locStock] = await Promise.all([
    getStockMap(ids),
    getColorStockMap(ids),
    multi ? getLocationStockMap(ids) : Promise.resolve(new Map<string, number>()),
  ]);
  // Stock left in no color, or in a color the product no longer has (a bill from
  // before its colors changed was voided). Shown on its own row, so it can be cleared.
  const leftover = new Map<string, Set<string>>(); // product id → color ids, "" = no color
  for (const p of products) {
    const listed = new Set(p.colors.length ? p.colors.map((c) => c.color.id) : [""]);
    for (const [key, qty] of multi ? locStock : colorStock) {
      const [productId, colorId] = key.split("|");
      if (productId === p.id && qty !== 0 && !listed.has(colorId)) leftover.set(p.id, (leftover.get(p.id) ?? new Set()).add(colorId));
    }
  }
  const goneColors = new Map(
    (await prisma.color.findMany({ where: { id: { in: [...leftover.values()].flatMap((s) => [...s]).filter(Boolean) } }, select: { id: true, name: true, hex: true } })).map((c) => [c.id, c])
  );
  const picked = multi && sp.location ? locations.find((l) => l.id === sp.location) : undefined;

  // Stock of a product (all colors) or one color, in one location.
  // colorId null = all colors, "" = only what is in no color.
  const atLocation = (productId: string, colorId: string | null, locationId: string) => {
    if (colorId !== null) return locStock.get(locStockKey(productId, colorId, locationId)) ?? 0;
    let sum = 0;
    for (const [k, q] of locStock) {
      const [pid, , lid] = k.split("|");
      if (pid === productId && lid === locationId) sum += q;
    }
    return sum;
  };
  // "Shop 40 · Warehouse 260" — only places that hold some.
  const breakdown = (productId: string, colorId: string | null, unit: Unit) =>
    locations
      .map((l) => ({ name: l.name, q: atLocation(productId, colorId, l.id) }))
      .filter((x) => x.q !== 0)
      .map((x) => `${x.name} ${formatQtyUnit(x.q, unit)}`)
      .join(" · ");

  // Link for a filter chip: keeps the other filters, changes only what's passed.
  // Passing a key as undefined clears that filter ("All").
  const tagHref = (change: { category?: string; color?: string; brand?: string; location?: string }) => {
    const f = { category: sp.category, color: sp.color, brand: sp.brand, location: sp.location, ...change };
    const qs = new URLSearchParams();
    if (sp.q) qs.set("q", sp.q);
    if (f.category) qs.set("category", f.category);
    if (f.color) qs.set("color", f.color);
    if (f.brand) qs.set("brand", f.brand);
    if (f.location) qs.set("location", f.location);
    const query = qs.toString();
    return query ? `/products?${query}` : "/products";
  };
  const tagClass = (on: boolean) =>
    `inline-flex h-8 items-center rounded-full border px-3.5 text-[13px] font-medium transition-colors duration-150 ${
      on
        ? "border-accent bg-accent-soft text-ink"
        : "border-line bg-surface text-ink-muted hover:bg-surface-alt"
    }`;

  return (
    <div>
      <PageHeader
        title="Products / Stock"
        description="Catalogue with sizes & variants, live stock levels and low-stock alerts."
        action={
          <div className="flex flex-wrap gap-2.5">
            {canImport && (
              <Link href="/products/import">
                <Button variant="secondary">Import from Excel</Button>
              </Link>
            )}
            {canEdit && (
              <Link href="/products/new">
                <Button>+ New product</Button>
              </Link>
            )}
          </div>
        }
      />

      <Panel>
        <SearchBar
          action="/products"
          q={sp.q}
          placeholder="Search name, code, brand, model, size, spec, color or category"
        >
          {sp.category && <input type="hidden" name="category" value={sp.category} />}
          {sp.color && <input type="hidden" name="color" value={sp.color} />}
          {sp.brand && <input type="hidden" name="brand" value={sp.brand} />}
          {sp.location && <input type="hidden" name="location" value={sp.location} />}
        </SearchBar>

        {categories.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3 md:px-6">
            <span className="mr-1 text-[13px] font-medium text-ink-muted">Product</span>
            <Link href={tagHref({ category: undefined })} className={tagClass(!sp.category)}>
              All
            </Link>
            {categories.map((c) => (
              <Link key={c.id} href={tagHref({ category: c.id })} className={tagClass(sp.category === c.id)}>
                {c.name} <span className="ml-1 text-ink-faint">{unitShort(c.unit as Unit)}</span>
              </Link>
            ))}
          </div>
        )}

        {usedColors.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3 md:px-6">
            <span className="mr-1 text-[13px] font-medium text-ink-muted">Color</span>
            <Link href={tagHref({ color: undefined })} className={tagClass(!sp.color)}>
              All
            </Link>
            {usedColors.map((c) => (
              <Link key={c.id} href={tagHref({ color: c.id })} className={`${tagClass(sp.color === c.id)} gap-1.5`}>
                <Swatch hex={c.hex} size={12} />
                {c.name}
              </Link>
            ))}
          </div>
        )}

        {usedBrands.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3 md:px-6">
            <span className="mr-1 text-[13px] font-medium text-ink-muted">Brand</span>
            <Link href={tagHref({ brand: undefined })} className={tagClass(!sp.brand)}>
              All
            </Link>
            {usedBrands.map((b) => (
              <Link key={b.id} href={tagHref({ brand: b.id })} className={tagClass(sp.brand === b.id)}>
                {b.name}
              </Link>
            ))}
          </div>
        )}

        {multi && (
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3 md:px-6">
            <span className="mr-1 text-[13px] font-medium text-ink-muted">Location</span>
            <Link href={tagHref({ location: undefined })} className={tagClass(!sp.location)}>
              All
            </Link>
            {locations.map((l) => (
              <Link key={l.id} href={tagHref({ location: l.id })} className={tagClass(sp.location === l.id)}>
                {l.name}
              </Link>
            ))}
          </div>
        )}

        {products.length === 0 ? (
          <EmptyState>
            {sp.q
              ? "No products match that search."
              : picked
                ? `Nothing has been stocked in ${picked.name} yet.`
                : "No products yet. Add your first product to begin."}
          </EmptyState>
        ) : (
          <div className="tablewrap">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Code</th>
                  <th className={thClass}>Product</th>
                  <th className={thNumClass}>{picked ? `In ${picked.name}` : "Stock"}</th>
                  {seeCost && <th className={thNumClass}>Avg cost</th>}
                  {canStock && <th className={thClass}>Adjust</th>}
                  <th className={thClass} />
                </tr>
              </thead>
              <tbody>
                {products.map((p) => {
                  const qty = stock.get(p.id) ?? 0;
                  const low = qty <= p.minStockMilli;
                  const unit = unitOf(p);
                  // Color variants: one row per color under the product (filtered to
                  // the chosen color chip, if any). The product row then shows the total.
                  const colors = colorsOf(p).filter((c) => !sp.color || c.id === sp.color);
                  const hasColors = colors.length > 0;
                  return (
                    <Fragment key={p.id}>
                    <tr className={rowClass}>
                      <td
                        className={`${tdClass} font-mono text-[13px] text-ink-muted`}
                        data-label="Code"
                      >
                        {p.code}
                      </td>
                      <td className={tdClass} data-label="Product">
                        <div className="text-right sm:text-left">
                          {seeLedger ? (
                            <Link
                              href={`/products/${p.id}/ledger${picked ? `?location=${picked.id}` : ""}`}
                              className="block font-medium text-ink hover:underline"
                              title="Stock ledger"
                            >
                              {p.name}
                            </Link>
                          ) : (
                            <span className="block font-medium text-ink">{p.name}</span>
                          )}
                          <div className="text-[13px] text-ink-muted">{productDetails(p)}</div>
                          {p.specification && (
                            <div className="text-[13px] text-ink-faint">{p.specification}</div>
                          )}
                        </div>
                      </td>
                      <td className={tdNumClass} data-label={picked ? `In ${picked.name}` : "Stock"}>
                        <span className="font-medium text-ink">
                          {hasColors && <span className="mr-1 font-sans text-[13px] font-normal text-ink-muted">Total</span>}
                          {formatQtyUnit(picked ? atLocation(p.id, null, picked.id) : qty, unit)}
                        </span>
                        {/* Low-stock is judged on the total across locations (client C's choice). */}
                        {low && (
                          <span className="ml-2">
                            <Badge tone="red">Low · min {formatQty(p.minStockMilli)}</Badge>
                          </span>
                        )}
                        {multi && (
                          <div className="font-sans text-[13px] font-normal text-ink-muted">
                            {picked ? `of ${formatQtyUnit(qty, unit)} total` : breakdown(p.id, null, unit)}
                          </div>
                        )}
                      </td>
                      {seeCost && (
                        <td className={tdNumClass} data-label="Avg cost">
                          {formatPKR(p.latestCostPaisa)}
                        </td>
                      )}
                      {canStock && (
                        <td className={tdClass} data-label="Adjust">
                          {hasColors ? (
                            <span className="text-[13px] text-ink-muted">Per color below</span>
                          ) : (
                            <StockAdjuster productId={p.id} unit={unit} locations={locations} defaultLocationId={picked?.id} />
                          )}
                        </td>
                      )}
                      <td className={`${tdClass} text-right`} data-label={hasMenu ? "Actions" : undefined}>
                        {hasMenu && (
                          <RowMenu>
                            {seeLedger && (
                              <Link href={`/products/${p.id}/ledger${picked ? `?location=${picked.id}` : ""}`}>Stock ledger</Link>
                            )}
                            {canEdit && <Link href={`/products/${p.id}/edit`}>Edit product</Link>}
                            {canDelete && (
                              <DeleteButton action={deleteProduct} hidden={{ productId: p.id }} />
                            )}
                          </RowMenu>
                        )}
                      </td>
                    </tr>
                    {[
                      ...colors.map((c) => ({ ...c, left: false })),
                      // Not under a color filter: that shows the one color asked for.
                      ...(sp.color ? [] : [...(leftover.get(p.id) ?? [])]).map((id) =>
                        id
                          ? { id, name: `${goneColors.get(id)?.name ?? "Color"} (removed color)`, hex: goneColors.get(id)?.hex ?? "#ffffff", left: true }
                          : { id: "", name: "No color", hex: "#ffffff", left: true }
                      ),
                    ].map((c) => (
                      <tr key={c.id} className="bg-surface-alt/40">
                        <td className={tdClass} />
                        <td className={tdClass} data-label="Color">
                          <span className="flex items-center gap-2 pl-4 text-[15px] text-ink sm:justify-start">
                            <Swatch hex={c.hex} size={14} />
                            {c.name}
                          </span>
                          {c.left && canStock && (
                            <p className="pl-4 text-[13px] text-ink-muted">
                              Take it out here with Adjust ±, then put it in the right color with Adjust ±.
                            </p>
                          )}
                        </td>
                        <td className={tdNumClass} data-label={`${c.name} stock`}>
                          {formatQtyUnit(
                            picked ? atLocation(p.id, c.id, picked.id) : (colorStock.get(stockKey(p.id, c.id)) ?? 0),
                            unit
                          )}
                          {multi && !picked && (
                            <div className="font-sans text-[13px] text-ink-muted">{breakdown(p.id, c.id, unit)}</div>
                          )}
                        </td>
                        {seeCost && <td className={tdClass} />}
                        {canStock && (
                          <td className={tdClass} data-label="Adjust">
                            <StockAdjuster productId={p.id} colorId={c.id || undefined} takeOutOnly={c.left} unit={unit} locations={locations} defaultLocationId={picked?.id} />
                          </td>
                        )}
                        <td className={tdClass} />
                      </tr>
                    ))}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Pagination
        basePath="/products"
        page={page}
        pageSize={PAGE_SIZE}
        total={total}
        params={{ q: sp.q, category: sp.category, color: sp.color, brand: sp.brand, location: sp.location }}
      />
    </div>
  );
}
