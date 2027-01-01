// Cash typed on an old bill goes into the account today. When the opening
// balance was counted AFTER the bill's date, that count usually already holds
// the money, and saving it again counts it twice. The form asks before saving.

import { prisma } from "@/lib/prisma";
import { formatPKR } from "@/lib/money";
import { requireMoneyAccountId } from "@/lib/money-accounts";
import type { Prisma } from "@/generated/prisma/client";

type Paid = { method: "CASH" | "CHEQUE" | "ONLINE"; amountPaisa: number; accountId?: string | null };
type PaidBill = { date: Date; payments: Paid[] };

const day = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** The question to ask, or null when no opening balance was counted after this bill. */
export async function oldBillMoneyWarning(
  billDate: Date,
  payments: Paid[],
  db: Prisma.TransactionClient = prisma
): Promise<string | null> {
  const found = await countedAlready([{ date: billDate, payments }], db);
  if (found.length === 0) return null;
  return (
    found
      .map(
        (f) =>
          `The opening balance of ${f.account} (${formatPKR(f.openingPaisa)}) was entered on ${day(f.enteredOn)}, ` +
          `after this bill's date. If that balance already included this ${formatPKR(f.paidPaisa)}, saving adds the money a second time. `
      )
      .join("") + "In that case go back and enter the bill for only the amount still owed."
  );
}

/** The same question for a file of old bills, asked once: the total for each account. */
export async function oldBillsMoneyWarning(bills: PaidBill[], db: Prisma.TransactionClient = prisma): Promise<string | null> {
  const found = await countedAlready(bills, db);
  if (found.length === 0) return null;
  return (
    found
      .map(
        (f) =>
          `The opening balance of ${f.account} (${formatPKR(f.openingPaisa)}) was entered on ${day(f.enteredOn)}, after the date of ` +
          `${f.bills} paid bill${f.bills === 1 ? "" : "s"} in this file. If that balance already included the ${formatPKR(f.paidPaisa)} paid on ${f.bills === 1 ? "it" : "them"}, ` +
          `saving adds the money a second time. `
      )
      .join("") + "In that case go back and enter those bills in the file for only the amount still owed."
  );
}

// Per account: what was paid on bills dated before its opening balance was entered.
async function countedAlready(bills: PaidBill[], db: Prisma.TransactionClient) {
  const byAccount = new Map<string, { date: Date; paisa: number }[]>();
  const main = new Map<"CASH" | "BANK", string>();
  for (const b of bills) {
    const paid = new Map<string, number>();
    for (const p of b.payments) {
      if (p.method === "CHEQUE") continue; // a cheque moves money only when it clears
      const kind = p.method === "CASH" ? "CASH" : "BANK";
      if (!p.accountId && !main.has(kind)) main.set(kind, await requireMoneyAccountId(db, kind));
      const id = p.accountId || main.get(kind)!;
      paid.set(id, (paid.get(id) ?? 0) + p.amountPaisa);
    }
    for (const [id, paisa] of paid) {
      if (!byAccount.has(id)) byAccount.set(id, []);
      byAccount.get(id)!.push({ date: b.date, paisa });
    }
  }
  const found: { account: string; openingPaisa: number; enteredOn: Date; bills: number; paidPaisa: number }[] = [];
  for (const [accountId, paid] of byAccount) {
    const counted = await db.moneyMovement.findFirst({
      where: { accountId, type: "ADJUST" },
      orderBy: [{ date: "asc" }, { id: "asc" }],
      include: { account: { select: { name: true } } },
    });
    if (!counted) continue;
    const before = paid.filter((p) => p.date < counted.date);
    if (before.length === 0) continue;
    found.push({
      account: counted.account.name,
      openingPaisa: counted.amountPaisa,
      enteredOn: counted.date,
      bills: before.length,
      paidPaisa: before.reduce((s, p) => s + p.paisa, 0),
    });
  }
  return found;
}
