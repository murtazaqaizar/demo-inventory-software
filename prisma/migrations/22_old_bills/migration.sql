-- Old bills (client request 2026-12-05): old paper bills entered after the
-- fact. They never move stock. RECORD = kept for reference only, counted in no
-- balance or report (those read ACTIVE bills only).
ALTER TYPE "InvoiceStatus" ADD VALUE 'RECORD';

ALTER TABLE "Invoice" ADD COLUMN "isOld" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Invoice" ADD COLUMN "oldBillNo" TEXT;
