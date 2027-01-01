"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireMoneyAccountId } from "@/lib/money-accounts";
import { safeAction } from "@/lib/action-errors";
import { TX_OPTIONS } from "@/lib/tx";
import { requirePermApi } from "@/lib/guards";
import { rupeesToPaisa } from "@/lib/money";

export type ActionResult = { ok: boolean; error?: string };

const chequeSchema = z.object({
  number: z.string().min(1, "Cheque number is required"),
  bank: z.string().min(1, "Bank is required"),
  amountRs: z.coerce.number().positive("Enter an amount"),
  chequeDate: z.string().optional(),
  direction: z.enum(["RECEIVED", "ISSUED"]),
  partyName: z.string().optional(),
});

export async function createCheque(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    await requirePermApi("chequeAdd");
    const parsed = chequeSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const d = parsed.data;
    await prisma.cheque.create({
      data: {
        number: d.number,
        bank: d.bank,
        amountPaisa: rupeesToPaisa(d.amountRs),
        chequeDate: d.chequeDate ? new Date(d.chequeDate) : new Date(),
        direction: d.direction,
        status: "PENDING",
        partyName: d.partyName || null,
      },
    });
    revalidatePath("/cheques");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

const statusSchema = z.object({
  chequeId: z.string().min(1),
  status: z.enum(["CLEARED", "BOUNCED"]),
  // Where the money landed when cleared: cashed at the bank counter (CASH in hand)
  // or deposited to the bank account. Ignored on BOUNCE.
  destination: z.enum(["CASH", "BANK"]).default("BANK"),
  // The exact account (client request 2026-12-18: many banks and wallets).
  // When given it wins over `destination`.
  accountId: z.string().optional(),
});

// Follow a cheque to cleared/bounced (feature 23). On CLEAR, move money in/out of the
// bank account (received = inflow, issued = outflow). BOUNCE moves nothing.
export async function setChequeStatus(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    await requirePermApi("chequeStatus");
    const parsed = statusSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: "Invalid input" };
    const { chequeId, status, destination, accountId: pickedId } = parsed.data;

    const cheque = await prisma.cheque.findUnique({ where: { id: chequeId } });
    if (!cheque) return { ok: false, error: "Cheque not found" };
    if (cheque.status !== "PENDING") return { ok: false, error: "Cheque is not pending" };

    let account: { id: string; name: string; kind: "CASH" | "BANK" } | null = null;
    if (status === "CLEARED") {
      if (pickedId) {
        account = await prisma.moneyAccount.findFirst({ where: { id: pickedId, active: true }, select: { id: true, name: true, kind: true } });
        if (!account) return { ok: false, error: "That account is gone or hidden. Refresh the page and pick another." };
      } else {
        const id = await requireMoneyAccountId(prisma, destination);
        account = await prisma.moneyAccount.findUnique({ where: { id }, select: { id: true, name: true, kind: true } });
      }
    }

    const changed = await prisma.$transaction(async (tx) => {
      // Only while it is still pending: two people clearing it at once, or a bill
      // edit removing it, must not move the money twice.
      const { count } = await tx.cheque.updateMany({
        where: { id: chequeId, status: "PENDING" },
        data: { status, clearedAt: status === "CLEARED" ? new Date() : null, accountId: account?.id ?? null },
      });
      if (count !== 1) return false;
      if (status === "CLEARED" && account) {
        // Cashed into hand, or deposited into / drawn on the account picked.
        // The note keeps its old "→ cash / bank" start: older code reads it back.
        await tx.moneyMovement.create({
          data: {
            accountId: account.id,
            type: "CHEQUE_CLEAR",
            amountPaisa: cheque.direction === "RECEIVED" ? cheque.amountPaisa : -cheque.amountPaisa,
            note: `Cheque ${cheque.number} (${cheque.direction}) → ${account.kind === "CASH" ? "cash" : "bank"} (${account.name})`,
          },
        });
      }
      return true;
    }, TX_OPTIONS);
    if (!changed) return { ok: false, error: "Someone else just changed this cheque. Refresh the page." };
    revalidatePath("/cheques");
    revalidatePath("/cash-bank");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}
