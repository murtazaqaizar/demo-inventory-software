import { requireUser } from "@/lib/guards";
import { listBrands, listCategories, listColors } from "@/lib/products";
import { PageHeader } from "@/components/ui";
import { ProductForm } from "./product-form";

export default async function NewProductPage() {
  const [user, categories, brands, colors] = await Promise.all([requireUser(), listCategories(), listBrands(), listColors()]);
  return (
    <div>
      <PageHeader title="New product" description="Add a product with its brand, model, size and units." />
      <ProductForm canSeeCost={user.role === "OWNER"} categories={categories} brands={brands} colors={colors} />
    </div>
  );
}
