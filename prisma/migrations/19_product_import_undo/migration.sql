-- Bulk imports are recorded so a wrong file can be undone (client C, 2026-11-30).
--
-- ProductImport: one row per import, listing the categories/brands/colors it
-- created. Product.importId tags each imported product. Additive only: existing
-- products get importId NULL (added by hand, or imported before undo existed).
-- Deleting an import row would just untag its products (ON DELETE SET NULL).

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "importId" TEXT;

-- CreateTable
CREATE TABLE "ProductImport" (
    "id" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "productCount" INTEGER NOT NULL,
    "categoryIds" TEXT[],
    "brandIds" TEXT[],
    "colorIds" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "undoneAt" TIMESTAMP(3),
    "undoneBy" TEXT,

    CONSTRAINT "ProductImport_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProductImport_createdAt_idx" ON "ProductImport"("createdAt");

-- CreateIndex
CREATE INDEX "Product_importId_idx" ON "Product"("importId");

-- AddForeignKey
ALTER TABLE "Product" ADD CONSTRAINT "Product_importId_fkey" FOREIGN KEY ("importId") REFERENCES "ProductImport"("id") ON DELETE SET NULL ON UPDATE CASCADE;

