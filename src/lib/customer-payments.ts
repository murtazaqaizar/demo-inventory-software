// Lump-sum payments on a customer's account (spec feature 21): recording one,
// warning when it is more than they owe, and reversing one entered by mistake.
// The server actions in customers/actions.ts call these inside a transaction.

import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { formatPKR } from "@/lib/money";
import { sameText } from "@/lib/same-text";
import { pickMoneyAccountId, requireMoneyAccountId } from "@/lib/money-accounts";
import { refundClearedCheques } from "@/lib/billing-effects";
import { lockCustomer } from "@/lib/returns";
import { SaveRefused } from "@/lib/action-errors";
import { docTotal, paymentCounts, sumPaid } from "@/lib/receivables";

type Tx = Prisma.TransactionClient;

export type CustomerPaymentInput = {
  customerId: string;
  customerName: string;
  amountPaisa: number;
  method: "CASH" | "CHEQUE" | "ONLINE";
  // The account cash / online money went into; blank = the main one.
  accountId?: string | null;
  note?: string;
  chequeNumber?: string;
  chequeBank?: string;
  chequeDate?: Date;
  // Bills this payment was received against (client request 2026-12-08). The
  // caller has checked each belongs to the customer and is owed that much.
  allocations?: { invoiceId: string; amountPaisa: number }[];
  // Part of an earlier payment recorded again: the money is already in
  // `accountId`, so that account is used even when it has been hidden since.
  reentry?: boolean;
};

// Everyone changing what these bills are paid with waits here, so two saves
// can't both count the same money. Bills first (in id order), then the customer.
async function lockBillsAndCustomer(tx: Tx, invoiceIds: string[], customerId: string) {
  if (invoiceIds.length > 0) {
    await tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" IN (${Prisma.join(invoiceIds)}) ORDER BY "id" FOR NO KEY UPDATE`;
  }
  await lockCustomer(tx, customerId);
}

// Hold a payment and its cheque until the transaction ends. Read the payment
// AFTER this: a reversal, or the cheque being cleared, may have just changed it.
async function lockPayment(tx: Tx, paymentId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${paymentId} FOR NO KEY UPDATE`;
  await tx.$queryRaw`
    SELECT c."id" FROM "Cheque" c JOIN "Payment" p ON p."chequeId" = c."id"
    WHERE p."id" = ${paymentId} FOR NO KEY UPDATE OF c
  `;
}

/** Why a payment can't be put against these bills, and their numbers when it can. */
export async function billLinksError(
  tx: Tx,
  customerId: string,
  links: { invoiceId: string; amountPaisa: number }[]
): Promise<{ error: string | null; billNos: number[] }> {
  if (links.length === 0) return { error: null, billNos: [] };
  const ids = links.map((l) => l.invoiceId);
  const bills = await tx.invoice.findMany({ where: { id: { in: ids }, customerId }, select: { id: true, number: true, status: true } });
  const owing = new Map((await billsOwingBeforeAdvance(tx, customerId, ids)).map((b) => [b.id, b.owingPaisa]));
  const billNos: number[] = [];
  for (const l of links) {
    const b = bills.find((x) => x.id === l.invoiceId);
    if (!b) return { error: "One of the bills is not this customer's. Refresh the page.", billNos: [] };
    if (b.status !== "ACTIVE") return { error: `Bill #${b.number} is not an active bill.`, billNos: [] };
    const owes = Math.max(0, owing.get(b.id) ?? 0);
    if (l.amountPaisa > owes) return { error: `Bill #${b.number} only owes ${formatPKR(owes)}.`, billNos: [] };
    billNos.push(b.number);
  }
  return { error: null, billNos };
}

// Cash/online move money straight into an account (feature 24). A cheque goes
// into the cheque register as PENDING, linked to the payment, so it can clear
// into the bank — or bounce, which puts the amount back on the customer.
export async function recordCustomerPaymentTx(tx: Tx, p: CustomerPaymentInput) {
  if (p.allocations?.length) {
    // Checked again now that nobody else can pay these bills: the same payment
    // sent twice at once would otherwise settle one bill twice.
    await lockBillsAndCustomer(tx, p.allocations.map((a) => a.invoiceId), p.customerId);
    const { error } = await billLinksError(tx, p.customerId, p.allocations);
    if (error) throw new SaveRefused(`${error} Nothing was saved.`);
  }
  // Checked before anything is written: in use, and the right kind.
  const accountId =
    p.method === "CHEQUE"
      ? null
      : p.reentry && p.accountId
        ? p.accountId
        : await pickMoneyAccountId(tx, p.method === "CASH" ? "CASH" : "BANK", p.accountId);
  if (p.method === "CHEQUE") {
    await lockAndCheckCheque(tx, { number: p.chequeNumber, bank: p.chequeBank, amountPaisa: p.amountPaisa, direction: "RECEIVED" });
  }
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
      accountId,
      note: p.note || "Payment received",
      ...(p.allocations?.length ? { allocations: { create: p.allocations } } : {}),
    },
  });

  if (accountId) {
    await tx.moneyMovement.create({
      data: { accountId, type: "CUSTOMER_PAYMENT", amountPaisa: p.amountPaisa, note: `Payment from ${p.customerName}` },
    });
  }
  return payment;
}

/** A cheque "not from a customer" can't carry a customer's name: it would never come off what they owe. */
export async function customerNameError(partyName?: string | null): Promise<string | null> {
  const name = partyName?.trim();
  if (!name) return null;
  const named = await prisma.customer.findFirst({
    where: { name: sameText(name), isCashCustomer: false },
    select: { name: true },
  });
  return named
    ? `${named.name} is one of your customers. Record the cheque as their payment, so it comes off what they owe.`
    : null;
}

type ChequeTyped = { number?: string; bank?: string; amountPaisa: number; direction: "RECEIVED" | "ISSUED" };

/**
 * The same cheque typed in twice (once here, once as a payment) would count its
 * money twice. Same number, bank and amount, and not bounced = the same cheque.
 * One whose payment was reversed or whose bill was voided may be entered again:
 * that is how a cheque put on the wrong customer is corrected. With no bank
 * typed the bank can't tell two cheques apart, so any bank counts.
 *
 * `ignoreInvoiceIds`: bills whose own cheques don't count, because this save is
 * replacing them (a bill being edited or re-issued).
 */
export async function sameChequeError(c: ChequeTyped, db: Tx = prisma, ignoreInvoiceIds: string[] = []): Promise<string | null> {
  const number = c.number?.trim();
  const bank = c.bank?.trim();
  if (!number) return null;
  const same = await db.cheque.findMany({
    where: {
      number: sameText(number),
      ...(bank ? { bank: sameText(bank) } : {}),
      amountPaisa: c.amountPaisa,
      direction: c.direction,
      status: { not: "BOUNCED" },
    },
    select: {
      bank: true,
      partyName: true,
      createdAt: true,
      payment: { select: { reversedAt: true } },
      invoicePayment: { select: { invoice: { select: { id: true, status: true } } } },
    },
  });
  const twin = same.find((t) => {
    const bill = t.invoicePayment?.invoice;
    return !t.payment?.reversedAt && bill?.status !== "VOIDED" && !(bill && ignoreInvoiceIds.includes(bill.id));
  });
  return twin
    ? `Cheque ${number} (${bank || twin.bank}) for ${formatPKR(c.amountPaisa)} is already entered${twin.partyName ? ` for ${twin.partyName}` : ""}, on ${twin.createdAt.toLocaleDateString("en-PK")}. Nothing was saved.${bank ? "" : " If this is another cheque, type its bank."}`
    : null;
}

/**
 * The same check at the moment of saving: call it inside the transaction, after
 * any bill, customer and product locks and just before the cheques are written.
 * Two people saving one cheque together take turns here, so the second sees the
 * first's. Stops the save (SaveRefused) when a cheque is already entered.
 *
 * Give it every cheque of the save in ONE call: they are held in one fixed order,
 * so two bills sharing two cheques can't each wait for the other.
 */
export async function lockAndCheckCheque(tx: Tx, cheques: ChequeTyped | ChequeTyped[], ignoreInvoiceIds: string[] = []): Promise<void> {
  const typed = (Array.isArray(cheques) ? cheques : [cheques]).filter((c) => c.number?.trim());
  const keys = [...new Set(typed.map((c) => `cheque:${c.direction}:${c.number!.trim().toLowerCase()}:${c.amountPaisa}`))].sort();
  for (const key of keys) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  const same = (a?: string, b?: string) => (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();
  for (const [i, c] of typed.entries()) {
    // Typed twice in this one save.
    if (typed.slice(0, i).some((o) => o.direction === c.direction && o.amountPaisa === c.amountPaisa && same(o.number, c.number) && same(o.bank, c.bank))) {
      throw new SaveRefused(`Cheque ${c.number!.trim()} for ${formatPKR(c.amountPaisa)} is entered twice here. Nothing was saved.`);
    }
    const twin = await sameChequeError(c, tx, ignoreInvoiceIds);
    if (twin) throw new SaveRefused(twin);
  }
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
  await lockPayment(tx, paymentId);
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
      // Out of the account it went into; older payments have none = the main one.
      const accountId = payment.accountId ?? (await requireMoneyAccountId(tx, payment.method === "CASH" ? "CASH" : "BANK"));
      await tx.moneyMovement.create({
        data: { accountId, type: "CUSTOMER_PAYMENT", amountPaisa: -payment.amountPaisa, note },
      });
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
  const gone = "That bill is no longer on this payment. Refresh the page.";
  const found = await tx.paymentAllocation.findUnique({
    where: { id: allocationId },
    select: { payment: { select: { id: true, customerId: true, allocations: { select: { invoiceId: true } } } } },
  });
  if (!found) return { ok: false, error: gone };
  await lockBillsAndCustomer(tx, found.payment.allocations.map((a) => a.invoiceId), found.payment.customerId);
  await lockPayment(tx, found.payment.id);

  const alloc = await tx.paymentAllocation.findUnique({
    where: { id: allocationId },
    include: {
      invoice: { select: { number: true } },
      payment: { include: { customer: { select: { name: true } }, cheque: { select: { status: true } }, allocations: true } },
    },
  });
  if (!alloc) return { ok: false, error: gone };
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
    // Its other bills go onto the new payment, except one that was voided or is
    // no longer this customer's since.
    const rest = payment.allocations.filter((a) => a.id !== alloc.id);
    const owing = new Map(
      (await billsOwingBeforeAdvance(tx, payment.customerId, rest.map((a) => a.invoiceId))).map((b) => [b.id, b.owingPaisa])
    );
    const created = await recordCustomerPaymentTx(tx, {
      customerId: payment.customerId,
      customerName: payment.customer.name,
      amountPaisa: left,
      method: payment.method,
      accountId: payment.accountId,
      reentry: true,
      note: `Re-entered without bill #${alloc.invoice.number} (was ${formatPKR(payment.amountPaisa)} on ${payment.date.toLocaleDateString("en-PK")})`,
      allocations: rest
        .map((a) => ({ invoiceId: a.invoiceId, amountPaisa: Math.min(a.amountPaisa, owing.get(a.invoiceId) ?? 0) }))
        .filter((a) => a.amountPaisa > 0),
    });
    newPaymentId = created.id;
  }
  return { ok: true, ...base, newPaymentId };
}

// What each of a customer's ACTIVE bills still owes before any unlinked advance
// is applied: its lines, less money taken at billing (bounced cheques excluded),
// less links from payments that still count. The same rule recordCustomerPayment
// checks, so a bill an advance has quietly settled can still be picked here.
// Oldest bill first.
export async function billsOwingBeforeAdvance(tx: Tx, customerId: string, invoiceIds?: string[]) {
  const bills = await tx.invoice.findMany({
    where: { customerId, status: "ACTIVE", ...(invoiceIds ? { id: { in: invoiceIds } } : {}) },
    orderBy: [{ date: "asc" }, { number: "asc" }],
    select: {
      id: true,
      number: true,
      discountPaisa: true,
      date: true,
      items: { select: { qtyMilli: true, ratePaisa: true, isSample: true } },
      payments: { select: { amountPaisa: true, cheque: { select: { status: true } } } },
      allocations: {
        // A bill moved to another customer is not paid by the old one's money.
        where: { payment: { customerId } },
        select: { amountPaisa: true, payment: { select: { amountPaisa: true, reversedAt: true, cheque: { select: { status: true } } } } },
      },
    },
  });
  return bills.map((b) => ({
    id: b.id,
    number: b.number,
    date: b.date,
    owingPaisa:
      docTotal(b) -
      sumPaid(b.payments) -
      b.allocations.filter((a) => paymentCounts(a.payment)).reduce((s, a) => s + a.amountPaisa, 0),
  }));
}

/**
 * How much of a payment is held by bills. A voided bill, or one moved to another
 * customer, lets go of the money: it is advance again.
 */
function linkedPaisa(payment: {
  customerId: string;
  allocations: { amountPaisa: number; invoice: { status: string; customerId: string } }[];
}): number {
  return payment.allocations
    .filter((a) => a.invoice.status === "ACTIVE" && a.invoice.customerId === payment.customerId)
    .reduce((s, a) => s + a.amountPaisa, 0);
}

// Put part of a payment's advance against one bill (client request 2026-12-09):
// a payment saved without ticking a bill can be tied to the bill it was for.
// Only the link is added; no money moves and the payment keeps its date, so any
// login may do it (like "Keep as advance", its opposite). A link to the same
// bill again adds to the amount already linked.
export async function addBillToPaymentTx(
  tx: Tx,
  input: { paymentId: string; invoiceId: string; amountPaisa: number }
): Promise<
  | { ok: true; customerId: string; customerName: string; billNo: number; amountPaisa: number; paymentPaisa: number }
  | { ok: false; error: string }
> {
  if (!Number.isInteger(input.amountPaisa) || input.amountPaisa <= 0) return { ok: false, error: "Enter an amount more than zero." };
  const owner = await tx.payment.findUnique({ where: { id: input.paymentId }, select: { customerId: true } });
  if (!owner) return { ok: false, error: "Payment not found. Refresh the page." };
  await lockBillsAndCustomer(tx, [input.invoiceId], owner.customerId);
  await lockPayment(tx, input.paymentId);
  const payment = await tx.payment.findUnique({
    where: { id: input.paymentId },
    include: { customer: { select: { name: true } }, cheque: { select: { status: true } }, allocations: { select: { amountPaisa: true, invoice: { select: { status: true, customerId: true } } } } },
  });
  if (!payment) return { ok: false, error: "Payment not found. Refresh the page." };
  if (payment.reversedAt) return { ok: false, error: "This payment was reversed, so it can't be put against a bill." };
  if (!paymentCounts(payment)) return { ok: false, error: "This cheque bounced, so the payment doesn't count against any bill." };

  const advance = payment.amountPaisa - linkedPaisa(payment);
  if (input.amountPaisa > advance) {
    return { ok: false, error: `Only ${formatPKR(Math.max(0, advance))} of this payment is advance (not against a bill).` };
  }
  const [bill] = await billsOwingBeforeAdvance(tx, payment.customerId, [input.invoiceId]);
  if (!bill) return { ok: false, error: "That bill is not one of this customer's active bills. Refresh the page." };
  if (input.amountPaisa > bill.owingPaisa) {
    return { ok: false, error: `Bill #${bill.number} only owes ${formatPKR(Math.max(0, bill.owingPaisa))} after the payments already against it.` };
  }

  await tx.paymentAllocation.upsert({
    where: { paymentId_invoiceId: { paymentId: payment.id, invoiceId: bill.id } },
    create: { paymentId: payment.id, invoiceId: bill.id, amountPaisa: input.amountPaisa },
    update: { amountPaisa: { increment: input.amountPaisa } },
  });
  return {
    ok: true,
    customerId: payment.customerId,
    customerName: payment.customer.name,
    billNo: bill.number,
    amountPaisa: input.amountPaisa,
    paymentPaisa: payment.amountPaisa,
  };
}
