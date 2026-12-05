-- Excel import of old paper bills (client request 2026-12-05). Each import is
-- kept so it can be undone: the bills point at it, and it lists the customers it
-- created and the cash/bank rows its payments wrote.
CREATE TABLE "BillImport" (
    "id" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "billCount" INTEGER NOT NULL,
    "customerIds" TEXT[],
    "movementIds" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "undoneAt" TIMESTAMP(3),
    "undoneBy" TEXT,

    CONSTRAINT "BillImport_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "BillImport_createdAt_idx" ON "BillImport"("createdAt");

ALTER TABLE "Invoice" ADD COLUMN "importId" TEXT;
CREATE INDEX "Invoice_importId_idx" ON "Invoice"("importId");
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_importId_fkey" FOREIGN KEY ("importId") REFERENCES "BillImport"("id") ON DELETE SET NULL ON UPDATE CASCADE;
