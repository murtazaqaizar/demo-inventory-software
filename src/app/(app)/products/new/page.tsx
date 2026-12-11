import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { listBrands, listCategories, listColors, listLocations } from "@/lib/products";
import { PageHeader } from "@/components/ui";
import { ProductForm } from "./product-form";

export default async function NewProductPage() {
  const [user, categories, brands, colors, locations] = await Promise.all([
    requirePage("productEdit"),
    listCategories(),
    listBrands(),
    listColors(),
    listLocations(),
  ]);
  return (
    <div>
      <PageHeader title="New product" description="Add a product with its brand, model, size and units." />
      <ProductForm
        canSeeCost={can(user.access, "costs")}
        canSetStock={can(user.access, "productStock")}
        categories={categories}
        brands={brands}
        colors={colors}
        locations={locations}
      />
    </div>
  );
}
