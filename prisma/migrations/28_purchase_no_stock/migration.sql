-- Purchases bought for an outside sale (client request 2026-12-10): recorded,
-- but add nothing to stock. Additive; every existing purchase keeps adding stock.
ALTER TABLE "Purchase" ADD COLUMN "noStock" BOOLEAN NOT NULL DEFAULT false;
