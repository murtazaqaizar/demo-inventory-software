"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { safeAction } from "@/lib/action-errors";
import { requirePermApi } from "@/lib/guards";
import { formatPKR, rupeesToPaisa } from "@/lib/money";
import { audit } from "@/lib/audit";
import { sameText } from "@/lib/same-text";
import { closedPeriodError } from "@/lib/period";

export type ActionResult = { ok: boolean; error?: string };

// A hidden account is out of use: money put in it would be missing from every pick list.
const hiddenError = (a: { name: string; active: boolean }) =>
  a.active ? null : `${a.name} is hidden on the Cash & Bank page. Bring it back first, or pick another account.`;

const drawingSchema = z.object({
  accountId: z.string().min(1),
  amountRs: z.coerce.number().min(0.01, "Enter an amount"),
  note: z.string().optional(),
});

// Owner withdrawal (spec feature 25): reduces money, excluded from expenses/profit.
export async function recordDrawing(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("cashMove");
    const parsed = drawingSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const closed = await closedPeriodError(new Date(), "A drawing");
    if (closed) return { ok: false, error: closed };
    const account = await prisma.moneyAccount.findUnique({ where: { id: parsed.data.accountId }, select: { name: true, active: true } });
    if (!account) return { ok: false, error: "That account no longer exists. Refresh the page." };
    const hidden = hiddenError(account);
    if (hidden) return { ok: false, error: hidden };
    await prisma.moneyMovement.create({
      data: {
        accountId: parsed.data.accountId,
        type: "DRAWING",
        amountPaisa: -rupeesToPaisa(parsed.data.amountRs),
        note: parsed.data.note || "Owner withdrawal",
      },
    });
    await audit(
      user,
      "CASH_DRAWING",
      "MoneyAccount",
      parsed.data.accountId,
      `Owner withdrawal of ${formatPKR(rupeesToPaisa(parsed.data.amountRs))} from ${account.name}${parsed.data.note ? ` — ${parsed.data.note}` : ""}`
    );
    revalidatePath("/cash-bank");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

const transferSchema = z.object({
  fromAccountId: z.string().min(1),
  toAccountId: z.string().min(1),
  amountRs: z.coerce.number().min(0.01, "Enter an amount"),
});

export async function recordTransfer(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("cashMove");
    const parsed = transferSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const { fromAccountId, toAccountId, amountRs } = parsed.data;
    if (fromAccountId === toAccountId) return { ok: false, error: "Pick two different accounts" };
    const closed = await closedPeriodError(new Date(), "A transfer");
    if (closed) return { ok: false, error: closed };
    const amountPaisa = rupeesToPaisa(amountRs);
    const pair = await prisma.moneyAccount.findMany({ where: { id: { in: [fromAccountId, toAccountId] } } });
    const from = pair.find((a) => a.id === fromAccountId);
    const to = pair.find((a) => a.id === toAccountId);
    if (!from || !to) return { ok: false, error: "One of those accounts no longer exists. Refresh the page." };
    const hidden = hiddenError(from) ?? hiddenError(to);
    if (hidden) return { ok: false, error: hidden };
    await prisma.$transaction([
      prisma.moneyMovement.create({
        data: { accountId: fromAccountId, type: "TRANSFER", amountPaisa: -amountPaisa, note: `Transfer to ${to.name}` },
      }),
      prisma.moneyMovement.create({
        data: { accountId: toAccountId, type: "TRANSFER", amountPaisa: amountPaisa, note: `Transfer from ${from.name}` },
      }),
    ]);
    await audit(user, "CASH_TRANSFER", "MoneyAccount", fromAccountId, `Transferred ${formatPKR(amountPaisa)} from ${from.name} to ${to.name}`);
    revalidatePath("/cash-bank");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

const adjustSchema = z.object({
  accountId: z.string().min(1),
  amountRs: z.coerce.number(),
  note: z.string().optional(),
});

// Opening balance / manual correction for an account (signed).
export async function adjustAccount(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("cashAdjust");
    const parsed = adjustSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: "Invalid input" };
    if (rupeesToPaisa(parsed.data.amountRs) === 0) return { ok: false, error: "Enter a non-zero amount" };
    const closed = await closedPeriodError(new Date(), "A balance change");
    if (closed) return { ok: false, error: closed };
    const account = await prisma.moneyAccount.findUnique({ where: { id: parsed.data.accountId }, select: { name: true, active: true } });
    if (!account) return { ok: false, error: "That account no longer exists. Refresh the page." };
    const hidden = hiddenError(account);
    if (hidden) return { ok: false, error: hidden };
    const amountPaisa = rupeesToPaisa(parsed.data.amountRs);
    await prisma.moneyMovement.create({
      data: {
        accountId: parsed.data.accountId,
        type: "ADJUST",
        amountPaisa,
        note: parsed.data.note || "Opening / adjustment",
      },
    });
    await audit(
      user,
      "CASH_ADJUST",
      "MoneyAccount",
      parsed.data.accountId,
      `Adjusted ${account.name} by ${amountPaisa > 0 ? "+" : "−"}${formatPKR(Math.abs(amountPaisa))}${parsed.data.note ? ` — ${parsed.data.note}` : ""}`
    );
    revalidatePath("/cash-bank");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

// ---------------------------------------------------------------------------
// The shop's own accounts (client request 2026-12-18: "two accounts in UBL, two
// in Bank Al Habib, then my JazzCash, Easypaisa ... I wanted to manually add my
// accounts"). JazzCash / Easypaisa are Bank-kind: money that is not cash in hand.
// Accounts are never deleted, only hidden, because their movements are history.

const accountSchema = z.object({
  name: z.string().trim().min(1, "Give the account a name, e.g. UBL 1").max(40, "Keep the name under 40 letters"),
  kind: z.enum(["CASH", "BANK"]).default("BANK"),
  detail: z.string().trim().max(80, "Keep the account number / note under 80 letters").optional(),
  openingRs: z.coerce.number().default(0),
});

export async function addMoneyAccount(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("cashAdjust");
    const parsed = accountSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const { name, kind, detail, openingRs } = parsed.data;
    const clash = await prisma.moneyAccount.findFirst({ where: { name: sameText(name) } });
    if (clash) return { ok: false, error: `There is already an account called ${clash.name}.` };
    const opening = rupeesToPaisa(openingRs);
    const closed = opening === 0 ? null : await closedPeriodError(new Date(), "An opening balance");
    if (closed) return { ok: false, error: closed };
    const account = await prisma.$transaction(async (tx) => {
      const account = await tx.moneyAccount.create({ data: { name, kind, detail: detail || null } });
      if (opening !== 0) {
        await tx.moneyMovement.create({
          data: { accountId: account.id, type: "ADJUST", amountPaisa: opening, note: "Opening balance" },
        });
      }
      return account;
    });
    await audit(user, "ACCOUNT_ADD", "MoneyAccount", account.id, `Added ${kind === "CASH" ? "cash" : "bank / wallet"} account ${name}${opening ? ` with opening balance ${formatPKR(opening)}` : ""}`);
    revalidatePath("/cash-bank");
    return { ok: true };
  }, (error) => ({ ok: false, error }));
}

const editAccountSchema = z.object({
  accountId: z.string().min(1),
  name: accountSchema.shape.name,
  detail: accountSchema.shape.detail,
});

export async function editMoneyAccount(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("cashAdjust");
    const parsed = editAccountSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const { accountId, name, detail } = parsed.data;
    const clash = await prisma.moneyAccount.findFirst({
      where: { name: sameText(name), id: { not: accountId } },
    });
    if (clash) return { ok: false, error: `There is already an account called ${clash.name}.` };
    const before = await prisma.moneyAccount.findUnique({ where: { id: accountId } });
    if (!before) return { ok: false, error: "That account no longer exists. Refresh the page." };
    await prisma.moneyAccount.update({ where: { id: accountId }, data: { name, detail: detail || null } });
    if (before.name !== name) await audit(user, "ACCOUNT_RENAME", "MoneyAccount", accountId, `Renamed account ${before.name} to ${name}`);
    revalidatePath("/cash-bank");
    return { ok: true };
  }, (error) => ({ ok: false, error }));
}

// Hide an account nobody pays into any more, or bring it back. The first Cash
// and first Bank account stay: every older payment with no account of its own
// belongs to them. An account still holding money can't be hidden, or that
// money would drop out of the pick lists while still counting in the totals.
export async function setMoneyAccountActive(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("cashAdjust");
    const accountId = String(formData.get("accountId") ?? "");
    const active = formData.get("active") === "true";
    const account = await prisma.moneyAccount.findUnique({ where: { id: accountId } });
    if (!account) return { ok: false, error: "That account no longer exists. Refresh the page." };
    if (!active) {
      const first = await prisma.moneyAccount.findFirst({ where: { kind: account.kind }, orderBy: { createdAt: "asc" }, select: { id: true } });
      if (first?.id === account.id) {
        return { ok: false, error: `${account.name} is the main ${account.kind === "CASH" ? "cash" : "bank"} account, so it can't be hidden. Rename it instead.` };
      }
      const bal = await prisma.moneyMovement.aggregate({ where: { accountId }, _sum: { amountPaisa: true } });
      const balance = bal._sum.amountPaisa ?? 0;
      if (balance !== 0) {
        return { ok: false, error: `${account.name} still holds ${formatPKR(balance)}. Transfer it to another account first, then hide it.` };
      }
    }
    await prisma.moneyAccount.update({ where: { id: accountId }, data: { active } });
    await audit(user, active ? "ACCOUNT_SHOW" : "ACCOUNT_HIDE", "MoneyAccount", accountId, `${active ? "Brought back" : "Hid"} account ${account.name}`);
    revalidatePath("/cash-bank");
    return { ok: true };
  }, (error) => ({ ok: false, error }));
}
