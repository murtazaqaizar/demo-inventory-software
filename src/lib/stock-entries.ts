import { Prisma } from "@/generated/prisma/client";

// What a stock movement stands for, for the reports that turn stock into money
// (income statement, balance sheet). Use on a query over `"StockMovement" m`.
//
// Movements written by a document (bill, purchase, return, transfer, and the
// reversing rows when one is voided) carry its id, and their cost is counted
// through that document. The rest were entered by hand on the Products page:
//
//   sample   a free sample given without a bill: a marketing cost
//   opening  the first count of stock the shop already had: not a gain
//   adjust   a count correction, breakage, loss, or goods put back with no
//            return recorded: a loss when stock goes down, a gain when it goes up
//
// A hand count is "opening" when its reason says so (the New product form, the
// Excel import and "Add stock" all write "Opening stock…"), or when the product had not yet
// been bought, sold, returned or sampled. After that, a correction is a real
// change in what the shop owns.
/** What "Add stock" on the Products page writes. Must start with "Opening" (see below). */
export const ADD_STOCK_REASON = "Opening stock added by hand";

export const STOCK_ENTRY_KIND = Prisma.sql`(
  CASE
    WHEN m."purchaseId" IS NOT NULL THEN 'purchase'
    WHEN m."invoiceId" IS NOT NULL THEN 'bill'
    WHEN m."creditNoteId" IS NOT NULL THEN 'return'
    WHEN m."transferId" IS NOT NULL OR m."type" = 'TRANSFER' THEN 'transfer'
    WHEN m."type" = 'SAMPLE_OUT' THEN 'sample'
    WHEN m."type" = 'ADJUST' AND (
      m."reason" ILIKE 'opening%'
      OR NOT EXISTS (
        SELECT 1 FROM "StockMovement" e
        WHERE e."productId" = m."productId" AND e."createdAt" < m."createdAt"
          AND e."type" NOT IN ('ADJUST', 'TRANSFER')
      )
    ) THEN 'opening'
    ELSE 'adjust'
  END
)`;

/** A movement's value at the cost it carried: positive into stock, negative out. */
export const STOCK_ENTRY_VALUE = Prisma.sql`ROUND(m."qtyMilli"::numeric * m."unitCostPaisa" / 1000)`;
