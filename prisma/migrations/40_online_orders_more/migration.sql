-- More for website orders (client request 2026-12-30): discount, money received and
-- courier on each order, stock counts to the website (off by default), and marking a
-- day as checked. Only adds; nothing existing changes. Safe to run before the new code.

-- AlterTable
ALTER TABLE "WebsiteConnection" ADD COLUMN     "keepForCounter" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "sendStock" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "stockResult" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "stockSentAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "WebsiteOrder" ADD COLUMN     "courier" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "discountPaisa" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "paidPaisa" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "refundedPaisa" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "tracking" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "WebsiteProduct" ADD COLUMN     "counted" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "WebsiteDayCheck" (
    "day" TEXT NOT NULL,
    "mark" TEXT NOT NULL,
    "by" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WebsiteDayCheck_pkey" PRIMARY KEY ("day")
);
