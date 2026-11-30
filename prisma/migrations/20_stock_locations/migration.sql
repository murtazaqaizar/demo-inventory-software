-- Stock locations: Shop, Warehouse, Godown 2… (client C, 2026-11-30).
--
-- Location is a managed list; "Shop" (id loc_shop) is created here. Every stock
-- movement and every bill / purchase / return line gets a locationId, DEFAULT
-- loc_shop — so all existing stock is in Shop and every current number stays the
-- same, and code that doesn't pass a location yet keeps working (it lands in Shop).
--
-- StockTransfer + movement type TRANSFER: moving stock between locations as two
-- movements (out of one, into the other) linked to one transfer slip.
-- A location with stock history can't be deleted (ON DELETE RESTRICT).

-- AlterEnum
ALTER TYPE "MovementType" ADD VALUE 'TRANSFER';

-- AlterTable
ALTER TABLE "StockMovement" ADD COLUMN     "locationId" TEXT NOT NULL DEFAULT 'loc_shop',
ADD COLUMN     "transferId" TEXT;

-- AlterTable
ALTER TABLE "PurchaseItem" ADD COLUMN     "locationId" TEXT NOT NULL DEFAULT 'loc_shop';

-- AlterTable
ALTER TABLE "InvoiceItem" ADD COLUMN     "locationId" TEXT NOT NULL DEFAULT 'loc_shop';

-- AlterTable
ALTER TABLE "CreditNoteItem" ADD COLUMN     "locationId" TEXT NOT NULL DEFAULT 'loc_shop';

-- CreateTable
CREATE TABLE "Location" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Location_pkey" PRIMARY KEY ("id")
);

-- The first location. Every existing stock row (given locationId loc_shop by the
-- column defaults above) points here, so it MUST exist before the foreign keys
-- below are added — Prisma's generated order would otherwise fail on them.
INSERT INTO "Location" ("id", "name", "updatedAt") VALUES ('loc_shop', 'Shop', CURRENT_TIMESTAMP);

-- CreateTable
CREATE TABLE "StockTransfer" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "fromLocationId" TEXT NOT NULL,
    "toLocationId" TEXT NOT NULL,
    "note" TEXT,
    "username" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StockTransfer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Location_name_key" ON "Location"("name");

-- CreateIndex
CREATE UNIQUE INDEX "StockTransfer_number_key" ON "StockTransfer"("number");

-- CreateIndex
CREATE INDEX "StockTransfer_createdAt_idx" ON "StockTransfer"("createdAt");

-- CreateIndex
CREATE INDEX "StockMovement_productId_colorId_locationId_idx" ON "StockMovement"("productId", "colorId", "locationId");

-- CreateIndex
CREATE INDEX "StockMovement_transferId_idx" ON "StockMovement"("transferId");

-- AddForeignKey
ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_fromLocationId_fkey" FOREIGN KEY ("fromLocationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_toLocationId_fkey" FOREIGN KEY ("toLocationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "StockTransfer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseItem" ADD CONSTRAINT "PurchaseItem_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceItem" ADD CONSTRAINT "InvoiceItem_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNoteItem" ADD CONSTRAINT "CreditNoteItem_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

