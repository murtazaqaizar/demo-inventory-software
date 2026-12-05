import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { PRODUCT_INCLUDE } from "@/lib/products";
import { productLabel } from "@/lib/product-label";
import { recentBillImports } from "@/lib/old-bill-import-db";
import { Button, PageHeader } from "@/components/ui";
import { BillImportClient } from "./import-client";
import type { RecentBillImport } from "./recent-imports";

// One transaction writes every bill of the file; give the action up to 60 s.
export const maxDuration = 60;

export const metadata = { title: "Import old bills" };

// Old bills from Excel (client request 2026-12-05). Needs Billing and Old bills.
export default async function ImportOldBillsPage() {
  const user = await requirePage("billing");
  if (!can(user.access, "oldBills")) redirect("/billing");

  const [units, products, imports] = await Promise.all([
    prisma.unit.findMany({ orderBy: { name: "asc" }, select: { name: true, short: true, decimals: true } }),
    prisma.product.findMany({ where: { active: true }, include: PRODUCT_INCLUDE, orderBy: { code: "asc" } }),
    recentBillImports(),
  ]);
  const recent: RecentBillImport[] = imports.map((im) => ({
    id: im.id,
    fileName: im.fileName,
    username: im.username,
    billCount: im.billCount,
    createdAt: im.createdAt.toISOString(),
    undoneAt: im.undoneAt?.toISOString() ?? null,
    undoneBy: im.undoneBy,
  }));

  return (
    <div>
      <PageHeader
        title="Import old bills"
        description="Add many old paper bills at once from an Excel (.xlsx) or CSV file. They never change stock. Nothing is saved until you check the preview and press Import."
        action={
          <Link href="/billing">
            <Button variant="secondary">← Billing</Button>
          </Link>
        }
      />
      <BillImportClient
        units={units}
        products={products.map((p) => ({ code: p.code, label: productLabel(p) }))}
        recent={recent}
      />
    </div>
  );
}
