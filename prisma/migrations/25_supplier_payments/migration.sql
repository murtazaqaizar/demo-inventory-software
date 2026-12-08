-- Client request 2026-12-08 (additive only):
--  * SupplierLedgerEntry.method: a supplier payment is paid from Cash or Bank
--    (NULL on older payments, which always took cash).
--  * MoneyMovement.supplierEntryId: links the cash/bank movement to the payment.
--  * SupplierPaymentAllocation: which credit purchases a supplier payment covers.
-- AlterTable
ALTER TABLE "SupplierLedgerEntry" ADD COLUMN     "method" "AccountKind";

-- AlterTable
ALTER TABLE "MoneyMovement" ADD COLUMN     "supplierEntryId" TEXT;

-- CreateTable
CREATE TABLE "SupplierPaymentAllocation" (
    "id" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "purchaseId" TEXT NOT NULL,
    "amountPaisa" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierPaymentAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SupplierPaymentAllocation_purchaseId_idx" ON "SupplierPaymentAllocation"("purchaseId");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierPaymentAllocation_entryId_purchaseId_key" ON "SupplierPaymentAllocation"("entryId", "purchaseId");

-- CreateIndex
CREATE INDEX "MoneyMovement_supplierEntryId_idx" ON "MoneyMovement"("supplierEntryId");

-- AddForeignKey
ALTER TABLE "SupplierPaymentAllocation" ADD CONSTRAINT "SupplierPaymentAllocation_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "SupplierLedgerEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierPaymentAllocation" ADD CONSTRAINT "SupplierPaymentAllocation_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MoneyMovement" ADD CONSTRAINT "MoneyMovement_supplierEntryId_fkey" FOREIGN KEY ("supplierEntryId") REFERENCES "SupplierLedgerEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

