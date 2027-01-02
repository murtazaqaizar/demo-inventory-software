// Money a bill pays out for outside goods (client request 2027-01-01).
//
// A custom line is something bought from outside for this customer. When the
// person ticks "I paid for this item now", its cost (qty × cost) leaves the
// chosen Cash or Bank account as the bill is saved. Unticked, the cost is only
// used for profit, as before.
//
// Every movement carries the bill's id, so an edit or a void puts back exactly
// what this bill took. It is not an expense: profit already counts the cost
// from the bill line.

import { MissingMoneyAccountError } from "@/lib/money-accounts";
import { dateInputValue } from "@/lib/dates";
import { lineAmount } from "@/lib/qty";
import type { SaleLine } from "@/lib/billing-effects";
import type { Prisma } from "@/generated/prisma/client";

type Tx = Prisma.TransactionClient;
type CostLine = Pick<SaleLine, "productId" | "description" | "qtyMilli" | "unitCostPaisa" | "costPaidFromId">;

/** What each ticked line takes, and from which account. */
export function outsideCosts(lines: CostLine[]): { accountId: string; amountPaisa: number; name: string }[] {
  return lines.flatMap((l) => {
    if (l.productId || !l.costPaidFromId) return [];
    const amountPaisa = lineAmount(l.qtyMilli, l.unitCostPaisa);
    return amountPaisa > 0 ? [{ accountId: l.costPaidFromId, amountPaisa, name: l.description ?? "item" }] : [];
  });
}

export const outsideCostTotal = (lines: CostLine[]) => outsideCosts(lines).reduce((s, c) => s + c.amountPaisa, 0);

/**
 * Take the money out, dated like the bill's own payments. `keepAccounts`: accounts
 * the bill being corrected already used, which may stay even if hidden since.
 */
export async function writeOutsideCosts(tx: Tx, bill: { id: string; number: number; date?: Date }, lines: CostLine[], keepAccounts: (string | null)[] = []) {
  const costs = outsideCosts(lines);
  if (costs.length === 0) return;
  // Hidden accounts are refused, as for the bill's payments. (One that no longer
  // exists is refused by the database when the bill line is saved.)
  const hidden = await tx.moneyAccount.findFirst({
    where: { id: { in: costs.map((c) => c.accountId).filter((id) => !keepAccounts.includes(id)) }, active: false },
    select: { kind: true, name: true },
  });
  if (hidden) {
    throw new MissingMoneyAccountError(hidden.kind, `${hidden.name} is hidden on the Cash & Bank page. Pick another account. Nothing was saved.`);
  }
  await tx.moneyMovement.createMany({
    data: costs.map((c) => ({
      accountId: c.accountId,
      type: "PURCHASE_PAYMENT" as const,
      amountPaisa: -c.amountPaisa,
      note: `Bill #${bill.number}: bought ${c.name} from outside`,
      invoiceId: bill.id,
      ...(bill.date ? { date: bill.date } : {}),
    })),
  });
}

// What this bill has taken from each account so far, after any reversals.
async function takenSoFar(tx: Tx, invoiceId: string): Promise<Map<string, number>> {
  const rows = await tx.moneyMovement.groupBy({ by: ["accountId"], where: { invoiceId }, _sum: { amountPaisa: true } });
  return new Map(rows.map((r) => [r.accountId, r._sum.amountPaisa ?? 0] as const).filter(([, sum]) => sum !== 0));
}

/** Put back whatever this bill took. Leave `date` out to date it today. */
export async function reverseOutsideCosts(tx: Tx, invoiceId: string, opts: { note: string; date?: Date }) {
  const taken = await takenSoFar(tx, invoiceId);
  if (taken.size === 0) return;
  await tx.moneyMovement.createMany({
    data: [...taken].map(([accountId, sum]) => ({
      accountId,
      type: "VOID_REVERSAL" as const,
      amountPaisa: -sum,
      note: opts.note,
      invoiceId,
      ...(opts.date ? { date: opts.date } : {}),
    })),
  });
}

/**
 * An edited bill: when the amounts, accounts or day changed, put the old money
 * back on the old day and take the new. Otherwise leave the cash book alone.
 * Call it after the bill row is updated, so two edits at once can't both run it.
 */
export async function changeOutsideCosts(
  tx: Tx,
  bill: { id: string; number: number; oldDate: Date; date: Date },
  lines: CostLine[],
  keepAccounts: (string | null)[] = []
) {
  const taken = await takenSoFar(tx, bill.id);
  const wanted = new Map<string, number>();
  for (const c of outsideCosts(lines)) wanted.set(c.accountId, (wanted.get(c.accountId) ?? 0) - c.amountPaisa);
  const same = taken.size === wanted.size && [...wanted].every(([id, sum]) => taken.get(id) === sum);
  // Compared by day: saving a bill dated today gives it the current time again.
  if (same && dateInputValue(bill.date) === dateInputValue(bill.oldDate)) return;
  await reverseOutsideCosts(tx, bill.id, { note: `Bill #${bill.number} edited: outside item money put back`, date: bill.oldDate });
  await writeOutsideCosts(tx, bill, lines, keepAccounts);
}
