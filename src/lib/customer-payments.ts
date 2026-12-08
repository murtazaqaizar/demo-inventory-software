// Lump-sum payments on a customer's account (spec feature 21): recording one,
// warning when it is more than they owe, and reversing one entered by mistake.
// The server actions in customers/actions.ts call these inside a transaction.

import type { Prisma } from "@/generated/prisma/client";
import { formatPKR } from "@/lib/money";
import { refundClearedCheques } from "@/lib/billing-effects";

type Tx = Prisma.TransactionClient;

export type CustomerPaymentInput = {
  customerId: string;
  customerName: string;
  amountPaisa: number;
  method: "CASH" | "CHEQUE" | "ONLINE";
  note?: string;
  chequeNumber?: string;
  chequeBank?: string;
  chequeDate?: Date;
  // Bills this payment was received against (client request 2026-12-08). The
  // caller has checked each belongs to the customer and is owed that much.
  allocations?: { invoiceId: string; amountPaisa: number }[];
};

// Cash/online move money straight into an account (feature 24). A cheque goes
// into the cheque register as PENDING, linked to the payment, so it can clear
// into the bank — or bounce, which puts the amount back on the customer.
export async function recordCustomerPaymentTx(tx: Tx, p: CustomerPaymentInput) {
  const cheque =
    p.method === "CHEQUE"
      ? await tx.cheque.create({
          data: {
            number: p.chequeNumber || "(no number)",
            bank: p.chequeBank || "(bank)",
            amountPaisa: p.amountPaisa,
            chequeDate: p.chequeDate ?? new Date(),
            direction: "RECEIVED",
            status: "PENDING",
            partyName: p.customerName,
          },
          select: { id: true },
        })
      : null;

  const payment = await tx.payment.create({
    data: {
      customerId: p.customerId,
      amountPaisa: p.amountPaisa,
      method: p.method,
      chequeId: cheque?.id ?? null,
      note: p.note || "Payment received",
      ...(p.allocations?.length ? { allocations: { create: p.allocations } } : {}),
    },
  });

  if (p.method !== "CHEQUE") {
    const account = await tx.moneyAccount.findFirst({ where: { kind: p.method === "CASH" ? "CASH" : "BANK" } });
    if (account) {
      await tx.moneyMovement.create({
        data: { accountId: account.id, type: "CUSTOMER_PAYMENT", amountPaisa: p.amountPaisa, note: `Payment from ${p.customerName}` },
      });
    }
  }
  return payment;
}

// A payment bigger than what the customer owes leaves them in advance, and that
// advance silently settles their next bills. Usually that's a typo or a payment
// meant for someone else, so the form asks once before saving it.
export function overpaymentWarning(name: string, balancePaisa: number, amountPaisa: number): string | null {
  if (amountPaisa <= Math.max(0, balancePaisa)) return null;
  const owes = balancePaisa > 0 ? `owes only ${formatPKR(balancePaisa)}` : "owes nothing";
  return `${name} ${owes}. ${formatPKR(amountPaisa)} would leave ${formatPKR(amountPaisa - Math.max(0, balancePaisa))} as an advance that settles their next bills.`;
}

// Undo a lump-sum payment entered by mistake. The payment is never deleted
// (accounting P1): it is marked REVERSED, stays on the statement with a
// reversing line, and stops counting toward what the customer paid. Its money
// goes back out of the account it came into, dated today, so the cash book shows
// both sides. A PENDING cheque is handed back (marked BOUNCED, never presented),
// a CLEARED one is refunded, a BOUNCED one is left as the history it is.
export async function reverseCustomerPaymentTx(
  tx: Tx,
  paymentId: string,
  by: { userId?: string | null; reason?: string } = {}
): Promise<{ ok: true; customerId: string; amountPaisa: number; method: string } | { ok: false; error: string }> {
  const payment = await tx.payment.findUnique({ where: { id: paymentId }, include: { cheque: true, customer: { select: { name: true } } } });
  if (!payment) return { ok: false, error: "Payment not found" };
  if (payment.reversedAt) return { ok: false, error: "This payment was already reversed." };
  const note = `Payment from ${payment.customer.name} reversed`;

  await tx.payment.update({
    where: { id: payment.id },
    data: { reversedAt: new Date(), reversedById: by.userId ?? null, reverseNote: by.reason || null },
  });

  if (payment.method === "CHEQUE" && payment.cheque) {
    if (payment.cheque.status === "CLEARED") await refundClearedCheques(tx, [payment.cheque.id], note);
    if (payment.cheque.status === "PENDING") {
      await tx.cheque.update({ where: { id: payment.cheque.id }, data: { status: "BOUNCED", clearedAt: null } });
    }
  } else {
    if (payment.method === "CASH" || payment.method === "ONLINE") {
      const account = await tx.moneyAccount.findFirst({ where: { kind: payment.method === "CASH" ? "CASH" : "BANK" } });
      if (account) {
        await tx.moneyMovement.create({
          data: { accountId: account.id, type: "CUSTOMER_PAYMENT", amountPaisa: -payment.amountPaisa, note },
        });
      }
    }
  }
  return { ok: true, customerId: payment.customerId, amountPaisa: payment.amountPaisa, method: payment.method };
}

// Take one bill off a payment (client request 2026-12-08), e.g. it was ticked
// by mistake or twice. Chosen each time:
//   ADVANCE: the customer really paid it. Only the link goes; the money stays on
//            their account and settles their oldest bills.
//   REDUCE:  the customer didn't pay that part. A payment is never edited
//            (accounting P1), so the whole payment is REVERSED (its money goes
//            back out, dated today) and a new payment for the rest is recorded
//            today with the remaining bills. Cash/bank therefore net to minus the
//            bill's share, and the statement shows all three lines. Cash and
//            online payments only; a cheque can't be split, so a cheque payment
//            can only keep the money as advance (or be reversed as a whole).
export async function removeBillFromPaymentTx(
  tx: Tx,
  allocationId: string,
  mode: "ADVANCE" | "REDUCE",
  by: { userId?: string | null } = {}
): Promise<
  | { ok: true; customerId: string; customerName: string; billNo: number; billPaisa: number; paymentPaisa: number; newPaymentId: string | null }
  | { ok: false; error: string }
> {
  const alloc = await tx.paymentAllocation.findUnique({
    where: { id: allocationId },
    include: {
      invoice: { select: { number: true } },
      payment: { include: { customer: { select: { name: true } }, cheque: { select: { status: true } }, allocations: true } },
    },
  });
  if (!alloc) return { ok: false, error: "That bill is no longer on this payment. Refresh the page." };
  const { payment } = alloc;
  if (payment.reversedAt) return { ok: false, error: "This payment was reversed. Its bills no longer count." };
  const base = {
    customerId: payment.customerId,
    customerName: payment.customer.name,
    billNo: alloc.invoice.number,
    billPaisa: alloc.amountPaisa,
    paymentPaisa: payment.amountPaisa,
  };

  if (mode === "ADVANCE") {
    await tx.paymentAllocation.delete({ where: { id: alloc.id } });
    return { ok: true, ...base, newPaymentId: null };
  }

  if (payment.method !== "CASH" && payment.method !== "ONLINE") {
    return { ok: false, error: "A cheque payment can't be reduced. Keep the money as advance, or reverse the whole payment." };
  }
  const reason = `Bill #${alloc.invoice.number} taken off (${formatPKR(alloc.amountPaisa)})`;
  const reversed = await reverseCustomerPaymentTx(tx, payment.id, { userId: by.userId, reason });
  if (!reversed.ok) return reversed;

  const left = payment.amountPaisa - alloc.amountPaisa;
  let newPaymentId: string | null = null;
  if (left > 0) {
    const created = await recordCustomerPaymentTx(tx, {
      customerId: payment.customerId,
      customerName: payment.customer.name,
      amountPaisa: left,
      method: payment.method,
      note: `Re-entered without bill #${alloc.invoice.number} (was ${formatPKR(payment.amountPaisa)} on ${payment.date.toLocaleDateString("en-PK")})`,
      allocations: payment.allocations
        .filter((a) => a.id !== alloc.id)
        .map((a) => ({ invoiceId: a.invoiceId, amountPaisa: a.amountPaisa })),
    });
    newPaymentId = created.id;
  }
  return { ok: true, ...base, newPaymentId };
}
