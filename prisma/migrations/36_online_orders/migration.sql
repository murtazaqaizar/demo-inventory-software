-- Website orders in the shop software (client request 2026-12-27): read-only copies of
-- the website's orders and products, the connection settings, and the website order
-- number on a bill. Only adds; nothing existing changes. Safe to run before the new code.

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "websiteRef" TEXT;

-- CreateTable
CREATE TABLE "WebsiteConnection" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "url" TEXT NOT NULL DEFAULT '',
    "key" TEXT NOT NULL DEFAULT '',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "startDate" TIMESTAMP(3),
    "stockLocationId" TEXT,
    "cursorAt" TIMESTAMP(3),
    "cursorId" TEXT NOT NULL DEFAULT '',
    "lastTryAt" TIMESTAMP(3),
    "lastOkAt" TIMESTAMP(3),
    "lastError" TEXT,
    "productsAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WebsiteConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebsiteSyncError" (
    "id" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "message" TEXT NOT NULL,

    CONSTRAINT "WebsiteSyncError_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebsiteOrder" (
    "id" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "fulfilment" TEXT NOT NULL,
    "payment" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "customerPhone" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "subtotalPaisa" INTEGER NOT NULL,
    "shippingPaisa" INTEGER NOT NULL,
    "totalPaisa" INTEGER NOT NULL,
    "items" JSONB NOT NULL,
    "slips" JSONB NOT NULL,
    "placedAt" TIMESTAMP(3) NOT NULL,
    "websiteUpdatedAt" TIMESTAMP(3) NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedReason" TEXT,
    "closedBy" TEXT,
    "closedAt" TIMESTAMP(3),
    "acceptedMark" TEXT,
    "acceptedReason" TEXT,
    "acceptedBy" TEXT,
    "acceptedAt" TIMESTAMP(3),
    "tallyNote" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "WebsiteOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebsiteProduct" (
    "code" TEXT NOT NULL,
    "brand" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "pricePaisa" INTEGER,
    "stockQty" INTEGER NOT NULL,
    "isOnline" BOOLEAN NOT NULL,
    "seenAt" TIMESTAMP(3) NOT NULL,
    "productId" TEXT,
    "matchedBy" TEXT,
    "matchedAt" TIMESTAMP(3),

    CONSTRAINT "WebsiteProduct_pkey" PRIMARY KEY ("code")
);

-- CreateIndex
CREATE INDEX "WebsiteSyncError_at_idx" ON "WebsiteSyncError"("at");

-- CreateIndex
CREATE UNIQUE INDEX "WebsiteOrder_ref_key" ON "WebsiteOrder"("ref");

-- CreateIndex
CREATE INDEX "WebsiteOrder_placedAt_idx" ON "WebsiteOrder"("placedAt");

-- CreateIndex
CREATE INDEX "WebsiteOrder_customerPhone_idx" ON "WebsiteOrder"("customerPhone");

-- CreateIndex
CREATE INDEX "WebsiteProduct_productId_idx" ON "WebsiteProduct"("productId");

-- CreateIndex
CREATE INDEX "AuditLog_entity_entityId_idx" ON "AuditLog"("entity", "entityId");

-- CreateIndex
CREATE INDEX "Invoice_websiteRef_idx" ON "Invoice"("websiteRef");

-- AddForeignKey
ALTER TABLE "WebsiteProduct" ADD CONSTRAINT "WebsiteProduct_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;

