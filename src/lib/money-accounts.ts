import { prisma } from "@/lib/prisma";

// Balance of each money account = sum of its signed movements (spec feature 24).
export async function getAccountBalances(): Promise<
  { id: string; name: string; kind: "CASH" | "BANK"; balancePaisa: number }[]
> {
  const accounts = await prisma.moneyAccount.findMany({ orderBy: { kind: "asc" } });
  const sums = await prisma.moneyMovement.groupBy({
    by: ["accountId"],
    _sum: { amountPaisa: true },
  });
  const byId = new Map(sums.map((s) => [s.accountId, s._sum.amountPaisa ?? 0]));
  return accounts.map((a) => ({
    id: a.id,
    name: a.name,
    kind: a.kind,
    balancePaisa: byId.get(a.id) ?? 0,
  }));
}

// ---------------------------------------------------------------------------
// Every payment, refund, purchase or cheque that moves money must land in Cash
// in Hand or the Bank. These used to skip the movement quietly when the account
// was missing, so the record saved but Cash & Bank never changed (the same gap
// that hid expenses). Now the save stops and says why; the transaction rolls
// back, so nothing is half-saved.

export type MoneyKind = "CASH" | "BANK";

const KIND_NAME: Record<MoneyKind, string> = { CASH: "Cash in Hand", BANK: "Bank" };

export class MissingMoneyAccountError extends Error {
  constructor(kind: MoneyKind) {
    super(`There is no ${KIND_NAME[kind]} account, so this money has nowhere to go. Nothing was saved. Set one up on the Cash & Bank page first.`);
    this.name = "MissingMoneyAccountError";
  }
}

type AccountReader = { moneyAccount: { findFirst: typeof prisma.moneyAccount.findFirst } };

/** The first (oldest) account of `kind`, or throw MissingMoneyAccountError. */
export async function requireMoneyAccountId(db: AccountReader, kind: MoneyKind): Promise<string> {
  const account = await db.moneyAccount.findFirst({ where: { kind }, orderBy: { createdAt: "asc" }, select: { id: true } });
  if (!account) throw new MissingMoneyAccountError(kind);
  return account.id;
}

/** Look `kind` up in a map built by getMoneyAccountIds, or throw. */
export function accountIdOrThrow(accounts: Map<string, string>, kind: MoneyKind): string {
  const id = accounts.get(kind);
  if (!id) throw new MissingMoneyAccountError(kind);
  return id;
}
