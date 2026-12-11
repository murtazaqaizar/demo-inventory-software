import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { Button, PageHeader } from "@/components/ui";
import type { ShopLists } from "@/lib/sheet-file";
import { recentImports } from "@/lib/product-import-db";
import { listLocations } from "@/lib/products";
import { ImportClient } from "./import-client";
import type { RecentImport } from "./recent-imports";

// The import action writes hundreds of products in one transaction. Server Actions
// take their time limit from the page that calls them (Next.js maxDuration docs),
// so this gives runImport up to 60 s on Vercel.
export const maxDuration = 60;

// Only with Import products ticked: the page redirects others, and the actions
// themselves also refuse them.
export default async function ImportProductsPage() {
  await requirePage("productImport");

  // The shop's lists, for the template's "Your lists" sheet; and the last imports, to undo.
  const [units, categories, brands, colors, imports, locations] = await Promise.all([
    prisma.unit.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, short: true, decimals: true } }),
    prisma.category.findMany({ orderBy: { name: "asc" }, select: { name: true, unit: { select: { short: true } } } }),
    prisma.brand.findMany({ orderBy: { name: "asc" }, select: { name: true } }),
    prisma.color.findMany({ orderBy: { name: "asc" }, select: { name: true } }),
    recentImports(),
    listLocations(),
  ]);
  const recent: RecentImport[] = imports.map((im) => ({
    id: im.id,
    fileName: im.fileName,
    username: im.username,
    productCount: im.productCount,
    remaining: im._count.products,
    createdAt: im.createdAt.toISOString(),
    undoneAt: im.undoneAt?.toISOString() ?? null,
    undoneBy: im.undoneBy,
  }));
  const lists: ShopLists = {
    units: units.map(({ name, short, decimals }) => ({ name, short, decimals })),
    categories: categories.map((c) => ({ name: c.name, unit: c.unit.short })),
    brands: brands.map((b) => b.name),
    colors: colors.map((c) => c.name),
    locations: locations.map((l) => l.name),
  };

  return (
    <div>
      <PageHeader
        title="Import products"
        description="Add many products at once from an Excel (.xlsx) or CSV file. Nothing is saved until you check the preview and press Import."
        action={
          <Link href="/products">
            <Button variant="secondary">← Products</Button>
          </Link>
        }
      />
      <ImportClient lists={lists} unitShort={Object.fromEntries(units.map((u) => [u.id, u.short]))} recent={recent} />
    </div>
  );
}
