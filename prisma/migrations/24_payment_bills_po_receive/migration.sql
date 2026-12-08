-- Client request 2026-12-08 (additive only; no existing row changes meaning):
--  * PaymentAllocation: which bills a lump-sum payment was received against.
--  * Purchase.paidFrom + MoneyMovement.purchaseId: a purchase paid on the spot
--    takes the money out of Cash in Hand or the Bank. Old purchases keep
--    paidFrom NULL, so past cash balances do not move.
--  * PurchaseOrder.supplierId / purchaseId and PurchaseOrderItem.productId /
--    colorId: a PO names a supplier and stock items, and is received into stock
--    through a real purchase.
-- AlterEnum
ALTER TYPE "MoneyMovementType" ADD VALUE 'PURCHASE_PAYMENT';

-- AlterTable
ALTER TABLE "Purchase" ADD COLUMN     "paidFrom" "AccountKind";

-- AlterTable
ALTER TABLE "MoneyMovement" ADD COLUMN     "purchaseId" TEXT;

-- AlterTable
ALTER TABLE "PurchaseOrder" ADD COLUMN     "purchaseId" TEXT,
ADD COLUMN     "supplierId" TEXT;

-- AlterTable
ALTER TABLE "PurchaseOrderItem" ADD COLUMN     "colorId" TEXT,
ADD COLUMN     "productId" TEXT;

-- CreateTable
CREATE TABLE "PaymentAllocation" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "amountPaisa" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PaymentAllocation_invoiceId_idx" ON "PaymentAllocation"("invoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentAllocation_paymentId_invoiceId_key" ON "PaymentAllocation"("paymentId", "invoiceId");

-- CreateIndex
CREATE INDEX "MoneyMovement_purchaseId_idx" ON "MoneyMovement"("purchaseId");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseOrder_purchaseId_key" ON "PurchaseOrder"("purchaseId");

-- AddForeignKey
ALTER TABLE "PaymentAllocation" ADD CONSTRAINT "PaymentAllocation_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentAllocation" ADD CONSTRAINT "PaymentAllocation_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MoneyMovement" ADD CONSTRAINT "MoneyMovement_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrder" ADD CONSTRAINT "PurchaseOrder_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrder" ADD CONSTRAINT "PurchaseOrder_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrderItem" ADD CONSTRAINT "PurchaseOrderItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrderItem" ADD CONSTRAINT "PurchaseOrderItem_colorId_fkey" FOREIGN KEY ("colorId") REFERENCES "Color"("id") ON DELETE SET NULL ON UPDATE CASCADE;

