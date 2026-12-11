import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { listBrands, listCategories, listColors } from "@/lib/products";
import { fromMilli } from "@/lib/qty";
import { PageHeader } from "@/components/ui";
import { ProductForm } from "../../new/product-form";

export default async function EditProductPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const user = await requirePage("productEdit");
  const canSeeCost = can(user.access, "costs");
  const { id } = await params;

  const [product, categories, brands, colors] = await Promise.all([
    prisma.product.findUnique({ where: { id }, include: { colors: { select: { colorId: true } } } }),
    listCategories(),
    listBrands(),
    listColors(),
  ]);
  if (!product) notFound();

  return (
    <div>
      <PageHeader title={`Edit ${product.code}`} description="Change this product's details." />
      <ProductForm
        canSeeCost={canSeeCost}
        categories={categories}
        brands={brands}
        colors={colors}
        initial={{
          id: product.id,
          name: product.name,
          size: product.size,
          variant: product.variant,
          brandId: product.brandId,
          model: product.model,
          specification: product.specification,
          colorIds: product.colors.map((c) => c.colorId),
          categoryId: product.categoryId,
          minStock: fromMilli(product.minStockMilli),
          // Without the cost permission, cost isn't sent to the browser at all.
          latestCostRs: canSeeCost ? product.latestCostPaisa / 100 : 0,
        }}
      />
    </div>
  );
}
