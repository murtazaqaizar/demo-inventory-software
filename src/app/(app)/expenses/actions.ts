"use server";

import { closedPeriodError } from "@/lib/period";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { SaveRefused, safeAction } from "@/lib/action-errors";
import { TX_OPTIONS } from "@/lib/tx";
import { requirePermApi } from "@/lib/guards";
import { formatPKR, rupeesToPaisa } from "@/lib/money";
import { audit } from "@/lib/audit";
import { sameText } from "@/lib/same-text";
import { isBuiltIn, isKnownHead, PERSONAL_HEAD } from "@/lib/expense-heads";

// `id`: the new record, when one was made.
export type ActionResult = { ok: boolean; error?: string; id?: string };

const expenseSchema = z.object({
  // Not sent for personal money, which has no head of its own.
  category: z.string().optional(),
  amountRs: z.coerce.number().min(0.01, "Enter an amount"),
  date: z.string().optional(),
  note: z.string().optional(),
  accountId: z.string().optional(), // Cash or Bank; blank means Cash
  // Client request 2026-12-18: "a cheque from this bank, or I transferred from
  // this bank, or I withdrew money via card from this bank to give to someone".
  payMethod: z.enum(["CASH", "CHEQUE", "TRANSFER", "CARD"]).optional(),
  chequeNo: z.string().trim().max(40).optional(),
  paidTo: z.string().trim().max(80).optional(),
  // Taken out for the owner's own use: a drawing, never a business cost.
  personal: z.string().optional(),
});

const METHOD_WORD = { CASH: "cash", CHEQUE: "cheque", TRANSFER: "transfer", CARD: "card / ATM" } as const;

// Record a running expense (spec feature 26) and reduce cash so money stays accurate.
export async function createExpense(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    await requirePermApi("expenseAdd");
    const parsed = expenseSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const d = parsed.data;

    const personal = d.personal === "1";
    const category = personal ? PERSONAL_HEAD : d.category ?? "";
    if (!category) return { ok: false, error: "Pick a head for the expense." };
    // The dropdown is only a suggestion; the server decides what counts as a
    // head, or a hand-made request could file an expense under anything.
    if (!personal && !(await isKnownHead(category))) {
      return { ok: false, error: `"${category}" is not one of your expense heads.` };
    }

    const amountPaisa = rupeesToPaisa(d.amountRs);
    const when = d.date ? new Date(d.date) : new Date();
    const closed = await closedPeriodError(when, "An expense");
    if (closed) return { ok: false, error: closed };

    // The money has to leave an account, or Cash & Bank would show more money
    // than the shop has. Refuse rather than save an expense nothing paid for.
    const account = d.accountId
      ? await prisma.moneyAccount.findUnique({ where: { id: d.accountId } })
      : await prisma.moneyAccount.findFirst({ where: { kind: "CASH" }, orderBy: { createdAt: "asc" } });
    if (!account) {
      return {
        ok: false,
        error: d.accountId
          ? "That account no longer exists."
          : "There is no Cash account to pay this from. Set one up on the Cash & Bank page first.",
      };
    }
    if (!account.active) return { ok: false, error: `${account.name} is hidden on the Cash & Bank page. Pick another account.` };
    // Cash leaves a Cash account; a cheque, transfer or card leaves a bank.
    const payMethod = account.kind === "CASH" ? "CASH" : d.payMethod && d.payMethod !== "CASH" ? d.payMethod : "TRANSFER";
    const chequeNo = payMethod === "CHEQUE" ? d.chequeNo || null : null;
    if (payMethod === "CHEQUE" && !chequeNo) return { ok: false, error: "Type the cheque number." };
    const paidTo = d.paidTo || null;

    const note = d.note?.trim() || null;
    // What Cash & Bank shows: head, who it went to, how, and the note.
    const how = payMethod === "CASH" ? "" : ` · ${METHOD_WORD[payMethod]}${chequeNo ? ` #${chequeNo}` : ""}`;
    const lineNote = movementNote(category, [paidTo ? `to ${paidTo}` : null, note].filter(Boolean).join(" — ") || null) + how;
    const id = await prisma.$transaction(async (tx) => {
      const expense = await tx.expense.create({
        data: { category, amountPaisa, note, date: when, paidFromId: account.id, payMethod, chequeNo, paidTo, personal },
      });
      await tx.moneyMovement.create({
        data: {
          accountId: account.id,
          // Personal money is an owner drawing: out of the account, never a cost.
          type: personal ? "DRAWING" : "EXPENSE",
          amountPaisa: -amountPaisa,
          // Head and note together, so the line in Cash & Bank says what it was for.
          note: lineNote,
          date: when,
          expenseId: expense.id,
        },
      });
      return expense.id;
    }, TX_OPTIONS);

    revalidatePath("/expenses");
    revalidatePath("/cash-bank");
    revalidatePath("/reports");
    return { ok: true, id };
}, (error) => ({ ok: false, error }));
}

function movementNote(category: string, note: string | null): string {
  return note ? `${category} — ${note}` : category;
}

// Void an expense entered by mistake (accounting rule: nothing is deleted). The
// expense stays on the list marked voided and stops counting in totals and
// profit; a reversing movement dated today puts the money back into the account
// it came from. Like voiding a purchase, it needs the same access as recording one.
export async function voidExpense(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("expenseVoid");
    const id = String(formData.get("expenseId") ?? "");
    const reason = String(formData.get("reason") ?? "").trim();
    if (!id) return { ok: false, error: "Missing expense" };
    if (!reason) return { ok: false, error: "Give a reason for voiding." };

    const expense = await prisma.expense.findUnique({
      where: { id },
      include: { movements: true },
    });
    if (!expense) return { ok: false, error: "Expense not found" };
    if (expense.voidedAt) return { ok: false, error: "Already voided" };
    const closed = await closedPeriodError(expense.date, "This expense");
    if (closed) return { ok: false, error: closed };

    // Put back exactly what left each account for this expense. An expense
    // entered before expenses were tied to their movement has none linked; those
    // were always paid from Cash. A personal one reverses as a drawing.
    const out = new Map<string, number>();
    for (const m of expense.movements) out.set(m.accountId, (out.get(m.accountId) ?? 0) + m.amountPaisa);
    if (expense.movements.length === 0) {
      const cashId =
        expense.paidFromId ??
        (await prisma.moneyAccount.findFirst({ where: { kind: "CASH" }, orderBy: { createdAt: "asc" } }))?.id;
      if (cashId) out.set(cashId, -expense.amountPaisa);
    }

    const now = new Date();
    const label = `Expense voided — ${movementNote(expense.category, expense.note)} (${reason})`;
    await prisma.$transaction(async (tx) => {
      // Guard against two voids racing: only the one that flips voidedAt goes on.
      const flipped = await tx.expense.updateMany({
        where: { id, voidedAt: null },
        data: { voidedAt: now, voidedById: user.id, voidReason: reason },
      });
      if (flipped.count === 0) throw new SaveRefused("Already voided");
      for (const [accountId, sum] of out) {
        if (sum === 0) continue;
        await tx.moneyMovement.create({
          data: { accountId, type: expense.personal ? "DRAWING" : "EXPENSE", amountPaisa: -sum, note: label, date: now, expenseId: id },
        });
      }
    }, TX_OPTIONS);

    await audit(
      user,
      "EXPENSE_VOID",
      "Expense",
      id,
      `Voided expense ${expense.category} ${formatPKR(expense.amountPaisa)}${expense.note ? ` (${expense.note})` : ""}: ${reason}`
    );

    revalidatePath("/expenses");
    revalidatePath("/cash-bank");
    revalidatePath("/reports");
    return { ok: true };
  }, (error) => ({ ok: false, error }));
}

// --- Expense heads the shop adds itself ------------------------------------
// The built-in seven cover the usual running costs; a shop always has one or two
// of its own (chai, packing, mobile load). Adding one here makes it available on
// the form from then on.

const headSchema = z.object({ name: z.string().min(1, "Type a name for the head").max(40) });

export async function addExpenseHead(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("expenseHeads");
    const parsed = headSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const name = parsed.data.name.trim();

    if (isBuiltIn(name)) return { ok: false, error: `"${name}" is already a built-in head.` };
    // Case-insensitive, so the list never shows "Chai" and "chai" side by side.
    const clash = await prisma.expenseHead.findFirst({
      where: { name: sameText(name) },
    });
    if (clash) {
      if (clash.active) return { ok: false, error: `"${clash.name}" is already on the list.` };
      // Retired earlier — bring it back rather than refusing on the unique index.
      await prisma.expenseHead.update({ where: { id: clash.id }, data: { active: true } });
      await audit(user, "EXPENSE_HEAD_RESTORE", "ExpenseHead", clash.id, `Restored expense head "${clash.name}"`);
      revalidatePath("/expenses");
      return { ok: true };
    }

    const created = await prisma.expenseHead.create({ data: { name } });
    await audit(user, "EXPENSE_HEAD_ADD", "ExpenseHead", created.id, `Added expense head "${name}"`);
    revalidatePath("/expenses");
    return { ok: true };
  }, (error) => ({ ok: false, error }));
}

export async function removeExpenseHead(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("expenseHeads");
    const id = String(formData.get("id") ?? "");
    if (!id) return { ok: false, error: "Which head?" };

    const head = await prisma.expenseHead.findUnique({ where: { id } });
    if (!head) return { ok: false, error: "That head no longer exists." };

    // Delete-or-hide, the same rule Products, Customers and Suppliers follow:
    // an expense stores the head's NAME, so hiding keeps old rows readable while
    // taking it off the form.
    const used = await prisma.expense.count({ where: { category: head.name } });
    if (used > 0) {
      await prisma.expenseHead.update({ where: { id }, data: { active: false } });
      await audit(user, "EXPENSE_HEAD_HIDE", "ExpenseHead", id, `Retired expense head "${head.name}" (${used} expenses keep it)`);
    } else {
      await prisma.expenseHead.delete({ where: { id } });
      await audit(user, "EXPENSE_HEAD_DELETE", "ExpenseHead", id, `Deleted unused expense head "${head.name}"`);
    }
    revalidatePath("/expenses");
    return { ok: true };
  }, (error) => ({ ok: false, error }));
}
