-- Billing permissions (client request 2026-12-11): making and editing bills are now
-- their own switches. Staff who have Billing could already do both, so they keep
-- both; voiding and re-issuing stay off until the owner ticks them.
UPDATE "User"
SET "permissions" = array_remove(array_remove("permissions", 'billMake'), 'billEdit') || ARRAY['billMake','billEdit']
WHERE "role" = 'STAFF' AND 'billing' = ANY("permissions");
