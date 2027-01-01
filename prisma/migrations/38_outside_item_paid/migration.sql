-- Pay for an outside (custom) item from Cash or Bank on the bill itself (client
-- request 2027-01-01). Additive only: both columns are nullable, so every existing
-- bill keeps meaning what it meant (cost for profit only, no money moved).
ALTER TABLE "InvoiceItem" ADD COLUMN "costPaidFromId" TEXT;
ALTER TABLE "InvoiceItem" ADD CONSTRAINT "InvoiceItem_costPaidFromId_fkey" FOREIGN KEY ("costPaidFromId") REFERENCES "MoneyAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "MoneyMovement" ADD COLUMN "invoiceId" TEXT;
CREATE INDEX "MoneyMovement_invoiceId_idx" ON "MoneyMovement"("invoiceId");
ALTER TABLE "MoneyMovement" ADD CONSTRAINT "MoneyMovement_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;
