-- Expenses can be voided (never deleted), say which account paid them, and are
-- tied to their cash/bank movement.

-- AlterTable
ALTER TABLE "MoneyMovement" ADD COLUMN     "expenseId" TEXT;

-- AlterTable
ALTER TABLE "Expense" ADD COLUMN     "paidFromId" TEXT,
ADD COLUMN     "voidReason" TEXT,
ADD COLUMN     "voidedAt" TIMESTAMP(3),
ADD COLUMN     "voidedById" TEXT;

-- CreateIndex
CREATE INDEX "MoneyMovement_expenseId_idx" ON "MoneyMovement"("expenseId");

-- AddForeignKey
ALTER TABLE "MoneyMovement" ADD CONSTRAINT "MoneyMovement_expenseId_fkey" FOREIGN KEY ("expenseId") REFERENCES "Expense"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_paidFromId_fkey" FOREIGN KEY ("paidFromId") REFERENCES "MoneyAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Backfill: tie each existing expense to the cash movement saved with it. They
-- were written in one transaction with the same date and amount, so link only
-- where that pair is unique on both sides; anything ambiguous stays unlinked
-- (voiding it then puts the money back into Cash, where all old expenses came from).
WITH e1 AS (
  SELECT e."id", e."date", e."amountPaisa", e."category", e."note"
  FROM "Expense" e
  WHERE (SELECT COUNT(*) FROM "Expense" x WHERE x."date" = e."date" AND x."amountPaisa" = e."amountPaisa") = 1
),
m1 AS (
  SELECT m."id", m."date", m."amountPaisa", m."accountId"
  FROM "MoneyMovement" m
  WHERE m."type" = 'EXPENSE' AND m."expenseId" IS NULL
    AND (SELECT COUNT(*) FROM "MoneyMovement" y
         WHERE y."type" = 'EXPENSE' AND y."date" = m."date" AND y."amountPaisa" = m."amountPaisa") = 1
),
pairs AS (
  SELECT e1."id" AS "expenseId", m1."id" AS "movementId", m1."accountId", e1."category", e1."note"
  FROM e1 JOIN m1 ON m1."date" = e1."date" AND m1."amountPaisa" = -e1."amountPaisa"
),
linked AS (
  UPDATE "MoneyMovement" m
  SET "expenseId" = p."expenseId",
      -- The movement used to carry only the head; show the expense's own note too.
      "note" = CASE WHEN p."note" IS NOT NULL AND p."note" <> '' AND m."note" = p."category"
                    THEN p."category" || ' — ' || p."note" ELSE m."note" END
  FROM pairs p
  WHERE m."id" = p."movementId"
  RETURNING p."expenseId", p."accountId"
)
UPDATE "Expense" e SET "paidFromId" = l."accountId" FROM linked l WHERE e."id" = l."expenseId";
