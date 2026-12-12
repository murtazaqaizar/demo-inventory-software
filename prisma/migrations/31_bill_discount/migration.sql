-- Discount on a bill or quotation (client request 2026-12-12: "a discount slot
-- ... if I enter a percentage of discount, it automatically reflects in my
-- total"). The percent is kept for printing, in hundredths of a percent
-- (1050 = 10.50%); the amount is worked out once, when the bill is saved, as
-- ROUND(lines total × percent), and is what every balance and report takes off.
-- Existing bills get 0 / 0: nothing about them changes.
ALTER TABLE "Invoice" ADD COLUMN "discountBps" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Invoice" ADD COLUMN "discountPaisa" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Quotation" ADD COLUMN "discountBps" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Quotation" ADD COLUMN "discountPaisa" INTEGER NOT NULL DEFAULT 0;
