-- Separate switches inside seven more pages (client request 2026-12-11), after
-- 29_billing_permissions did the same for Billing: the owner chooses what each
-- staff login can do on a page, not only whether they can open it.
--
-- Everyone who can open a page today can also do these things on it, so they
-- keep them. What was owner-only (delete and import products, reverse a
-- customer payment, delete customers) stays off until the owner ticks it.
--
-- Only adds to User.permissions. Code from before this change ignores the new
-- keys, so it is safe to run before the new code is live. A key already there
-- is taken out before the list is added back, so nothing appears twice.

UPDATE "User" u
SET "permissions" = ARRAY(SELECT k FROM unnest(u."permissions") AS k WHERE k <> ALL (x.keys)) || x.keys
FROM (
  SELECT s."id", array_agg(g.child ORDER BY g.n) AS keys
  FROM "User" s
  JOIN (VALUES
    (1,  'products',  'productEdit'),
    (2,  'products',  'productStock'),
    (3,  'purchases', 'purchaseAdd'),
    (4,  'purchases', 'purchaseEdit'),
    (5,  'purchases', 'purchaseVoid'),
    (6,  'customers', 'customerEdit'),
    (7,  'customers', 'customerPay'),
    (8,  'suppliers', 'supplierEdit'),
    (9,  'suppliers', 'supplierPay'),
    (10, 'suppliers', 'supplierDelete'),
    (11, 'cheques',   'chequeAdd'),
    (12, 'cheques',   'chequeStatus'),
    (13, 'cashBank',  'cashMove'),
    (14, 'cashBank',  'cashAdjust'),
    (15, 'expenses',  'expenseAdd'),
    (16, 'expenses',  'expenseVoid'),
    (17, 'expenses',  'expenseHeads')
  ) AS g(n, page, child) ON g.page = ANY(s."permissions")
  WHERE s."role" = 'STAFF'
  GROUP BY s."id"
) x
WHERE u."id" = x."id";
