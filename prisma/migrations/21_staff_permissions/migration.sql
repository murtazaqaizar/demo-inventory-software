-- Staff permissions (client request 2026-12-05): the owner ticks which pages
-- each staff login may open. Keys are listed in src/lib/permissions.ts.
ALTER TABLE "User" ADD COLUMN "permissions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Existing staff keep exactly the pages staff could open before this change
-- (DEFAULT_STAFF_PERMISSIONS in src/lib/permissions.ts). Nothing changes for
-- them until the owner unticks something.
UPDATE "User"
SET "permissions" = ARRAY['billing','quotations','returns','purchaseOrders','products','stockLedger','transfers','categories','customers']
WHERE "role" = 'STAFF';
