// Turning a saved quotation back into the bill form's starting state — used
// when editing the quotation and when accepting it as a bill.
import { fromMilli } from "@/lib/qty";
import { dateInputValue } from "@/lib/dates";
import type { BillSeed } from "@/app/(app)/billing/new/billing-builder";

type QuoteForSeed = {
  customerId: string;
  date: Date;
  discountPaisa: number;
  items: {
    productId: string | null;
    colorId: string | null;
    description: string | null;
    unit: string;
    qtyMilli: number;
    ratePaisa: number;
    unitCostPaisa: number;
    isSample: boolean;
  }[];
  payments: {
    method: string;
    amountPaisa: number;
    chequeNumber: string | null;
    chequeBank: string | null;
    chequeDate: string | null;
  }[];
};

export function quotationSeed(q: QuoteForSeed, date?: string): BillSeed {
  return {
    customerId: q.customerId,
    date: date ?? dateInputValue(q.date),
    discountRs: q.discountPaisa / 100,
    lines: q.items.map((it) => ({
      productId: it.productId,
      colorId: it.colorId,
      description: it.description,
      unit: it.unit,
      qty: fromMilli(it.qtyMilli),
      rateRs: it.ratePaisa / 100,
      // Cost goes to the browser only for custom lines (typed in by the user).
      // A stock line's cost is the owner's, and staff open these pages.
      costRs: it.productId ? 0 : it.unitCostPaisa / 100,
      isSample: it.isSample,
    })),
    payments: q.payments.map((p) => ({
      method: p.method as "CASH" | "CHEQUE" | "ONLINE",
      amountRs: p.amountPaisa / 100,
      chequeNumber: p.chequeNumber ?? undefined,
      chequeBank: p.chequeBank ?? undefined,
      chequeDate: p.chequeDate ?? undefined,
    })),
  };
}

export const quoteLabel = (n: number) => `Q-${n}`;
