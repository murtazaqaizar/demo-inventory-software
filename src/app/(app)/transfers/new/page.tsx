import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { toPickerProducts } from "@/lib/picker";
import { PRODUCT_INCLUDE, listLocations } from "@/lib/products";
import { getLocationStockMap } from "@/lib/stock";
import { EmptyState, PageHeader, Panel } from "@/components/ui";
import { TransferBuilder } from "../transfer-builder";

export default async function NewTransferPage() {
  const user = await requirePage("transfers");
  const [products, locations] = await Promise.all([
    prisma.product.findMany({ where: { active: true }, include: PRODUCT_INCLUDE, orderBy: { code: "asc" } }),
    listLocations(),
  ]);

  if (locations.length < 2) {
    return (
      <div>
        <PageHeader title="New transfer" />
        <Panel>
          <EmptyState>
            There is only one stock location.{" "}
            {user.role === "OWNER" ? (
              <>
                Add your warehouse on{" "}
                <Link href="/categories" className="underline">
                  Categories
                </Link>{" "}
                first.
              </>
            ) : (
              "Ask the owner to add another location first."
            )}
          </EmptyState>
        </Panel>
      </div>
    );
  }

  const locStock = Object.fromEntries(await getLocationStockMap(products.map((p) => p.id)));
  return (
    <div>
      <PageHeader title="New transfer" description="Move stock between locations. The total doesn't change — only where it is." />
      <TransferBuilder products={await toPickerProducts(products)} locations={locations} locStock={locStock} />
    </div>
  );
}
