import { prisma } from "@/lib/prisma";

// Balance of each money account = sum of its signed movements (spec feature 24).
export async function getAccountBalances(): Promise<
  { id: string; name: string; kind: "CASH" | "BANK"; detail: string | null; active: boolean; isMain: boolean; balancePaisa: number }[]
> {
  const accounts = await prisma.moneyAccount.findMany({ orderBy: [{ kind: "asc" }, { createdAt: "asc" }] });
  const sums = await prisma.moneyMovement.groupBy({
    by: ["accountId"],
    _sum: { amountPaisa: true },
  });
  const byId = new Map(sums.map((s) => [s.accountId, s._sum.amountPaisa ?? 0]));
  const mainIds = new Set<string>();
  for (const kind of ["CASH", "BANK"] as const) {
    const first = accounts.find((a) => a.kind === kind);
    if (first) mainIds.add(first.id);
  }
  return accounts.map((a) => ({
    id: a.id,
    name: a.name,
    kind: a.kind,
    detail: a.detail,
    active: a.active,
    isMain: mainIds.has(a.id),
    balancePaisa: byId.get(a.id) ?? 0,
  }));
}

/** An account as the pick lists show it: Cash first, then banks, oldest first. */
export type AccountOption = { id: string; name: string; kind: "CASH" | "BANK" };

/**
 * Accounts money can be paid into or out of today (hidden ones left out).
 * `used`: the accounts already on the bill or purchase being corrected. They stay
 * listed after being hidden, or the form would quietly move their money to
 * another account.
 */
export async function getAccountOptions(used: (string | null | undefined)[] = []): Promise<AccountOption[]> {
  const ids = used.filter((id): id is string => Boolean(id));
  const accounts = await prisma.moneyAccount.findMany({
    where: { OR: [{ active: true }, { id: { in: ids } }] },
    orderBy: [{ kind: "asc" }, { active: "desc" }, { createdAt: "asc" }],
    select: { id: true, name: true, kind: true, active: true },
  });
  return accounts.map((a) => ({ id: a.id, name: a.active ? a.name : `${a.name} (hidden)`, kind: a.kind }));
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
  constructor(kind: MoneyKind, message?: string) {
    super(message ?? `There is no ${KIND_NAME[kind]} account, so this money has nowhere to go. Nothing was saved. Set one up on the Cash & Bank page first.`);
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

/**
 * The account the person picked (client request 2026-12-18: many banks and
 * wallets), checked: it must exist, be in use, and be the right kind (cash
 * money into a Cash account, online money into a Bank or wallet). Nothing
 * picked = the first account of `kind`, as before.
 * `keepId`: the account the document being corrected already uses. It may stay
 * even if it was hidden since.
 */
export async function pickMoneyAccountId(
  db: { moneyAccount: { findUnique: typeof prisma.moneyAccount.findUnique; findFirst: typeof prisma.moneyAccount.findFirst } },
  kind: MoneyKind,
  requestedId?: string | null,
  keepId?: string | null
): Promise<string> {
  if (!requestedId) return requireMoneyAccountId(db, kind);
  const a = await db.moneyAccount.findUnique({ where: { id: requestedId }, select: { id: true, kind: true, active: true, name: true } });
  if (!a) throw new MissingMoneyAccountError(kind, "That account no longer exists. Refresh the page and pick another. Nothing was saved.");
  if (!a.active && a.id !== keepId) throw new MissingMoneyAccountError(kind, `${a.name} is hidden on the Cash & Bank page. Pick another account. Nothing was saved.`);
  if (a.kind !== kind) {
    throw new MissingMoneyAccountError(
      kind,
      kind === "CASH"
        ? `Cash has to go into a Cash account, not ${a.name}. Nothing was saved.`
        : `${a.name} is a Cash account. Online or bank money goes into a Bank or wallet account. Nothing was saved.`
    );
  }
  return a.id;
}

/** Look `kind` up in a map built by getMoneyAccountIds, or throw. */
export function accountIdOrThrow(accounts: Map<string, string>, kind: MoneyKind): string {
  const id = accounts.get(kind);
  if (!id) throw new MissingMoneyAccountError(kind);
  return id;
}
