"use server";

import { z } from "zod";
import { refresh, revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { safeAction } from "@/lib/action-errors";
import { TX_OPTIONS } from "@/lib/tx";
import { requireOwnerApi, requirePermApi } from "@/lib/guards";
import { formatPKR, rupeesToPaisa } from "@/lib/money";
import { audit } from "@/lib/audit";
import { docTotal, getCustomerBalance, paymentCounts, sumPaid } from "@/lib/receivables";
import {
  addBillToPaymentTx,
  overpaymentWarning,
  recordCustomerPaymentTx,
  removeBillFromPaymentTx,
  reverseCustomerPaymentTx,
} from "@/lib/customer-payments";

// `overpay`: the payment is more than the customer owes; the form shows this and
// asks the user to confirm before sending it again.
export type ActionResult = { ok: boolean; error?: string; message?: string; overpay?: string };

const customerSchema = z.object({
  name: z.string().min(1, "Name is required"),
  phone: z.string().optional(),
  openingBalanceRs: z.coerce.number().min(0).default(0),
  creditLimitRs: z.coerce.number().min(0).default(0),
});

export async function createCustomer(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("customerEdit");
    const parsed = customerSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };

    // Only the owner may seed an opening udhaar balance or set a credit limit (money side).
    const owner = user.role === "OWNER";

    await prisma.customer.create({
      data: {
        name: parsed.data.name,
        phone: parsed.data.phone || null,
        openingBalancePaisa: owner ? rupeesToPaisa(parsed.data.openingBalanceRs) : 0,
        creditLimitPaisa: owner ? rupeesToPaisa(parsed.data.creditLimitRs) : 0,
      },
    });
    revalidatePath("/customers");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

// --- Edit a customer ------------------------------------------------------
const editSchema = z.object({
  customerId: z.string().min(1),
  name: z.string().min(1, "Name is required"),
  phone: z.string().optional(),
  openingBalanceRs: z.coerce.number().min(0).optional(),
  creditLimitRs: z.coerce.number().min(0).optional(),
});

export async function updateCustomer(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("customerEdit");
    const parsed = editSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const d = parsed.data;

    const existing = await prisma.customer.findUnique({ where: { id: d.customerId } });
    if (!existing) return { ok: false, error: "Customer not found" };
    if (existing.isCashCustomer) return { ok: false, error: "The Cash Sale customer cannot be edited" };

    const owner = user.role === "OWNER";
    await prisma.customer.update({
      where: { id: d.customerId },
      data: {
        name: d.name,
        phone: d.phone || null,
        // Opening balance & credit limit are money-side — owner only.
        ...(owner && d.openingBalanceRs !== undefined ? { openingBalancePaisa: rupeesToPaisa(d.openingBalanceRs) } : {}),
        ...(owner && d.creditLimitRs !== undefined ? { creditLimitPaisa: rupeesToPaisa(d.creditLimitRs) } : {}),
      },
    });
    revalidatePath("/customers");
    revalidatePath("/aging");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

// --- Delete a customer ----------------------------------------------------
// Only allowed if they have no bills, payments or returns — otherwise their
// history (and your ledger) would be broken.
export async function deleteCustomer(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    await requirePermApi("customerDelete");
    const customerId = String(formData.get("customerId") ?? "");
    if (!customerId) return { ok: false, error: "Missing customer" };

    const customer = await prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer) return { ok: false, error: "Customer not found" };
    if (customer.isCashCustomer) return { ok: false, error: "The Cash Sale customer cannot be deleted" };

    const [invoices, payments, creditNotes] = await Promise.all([
      prisma.invoice.count({ where: { customerId } }),
      prisma.payment.count({ where: { customerId } }),
      prisma.creditNote.count({ where: { customerId } }),
    ]);

    // Has history → hide it (keeps their bills for your records). No history → delete fully.
    if (invoices + payments + creditNotes > 0) {
      await prisma.customer.update({ where: { id: customerId }, data: { active: false } });
      revalidatePath("/customers");
      revalidatePath("/aging");
      return { ok: true, message: `${customer.name} had bills, so it was hidden instead of deleted.` };
    }

    await prisma.customerProductPrice.deleteMany({ where: { customerId } });
    await prisma.customer.delete({ where: { id: customerId } });
    revalidatePath("/customers");
    return { ok: true, message: `${customer.name} deleted.` };
}, (error) => ({ ok: false, error }));
}

// Bring a hidden customer back.
export async function restoreCustomer(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    await requirePermApi("customerDelete");
    const customerId = String(formData.get("customerId") ?? "");
    if (!customerId) return { ok: false, error: "Missing customer" };
    await prisma.customer.update({ where: { id: customerId }, data: { active: true } });
    revalidatePath("/customers");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

const limitSchema = z.object({
  customerId: z.string().min(1),
  creditLimitRs: z.coerce.number().min(0),
});

// Credit limit (improvement 7): 0 means no limit.
export async function setCreditLimit(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    await requireOwnerApi();
    const parsed = limitSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: "Invalid input" };
    await prisma.customer.update({
      where: { id: parsed.data.customerId },
      data: { creditLimitPaisa: rupeesToPaisa(parsed.data.creditLimitRs) },
    });
    revalidatePath("/customers");
    revalidatePath("/aging");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

const paymentSchema = z.object({
  customerId: z.string().min(1),
  amountRs: z.coerce.number().positive("Enter an amount"),
  method: z.enum(["CASH", "CHEQUE", "ONLINE"]).default("CASH"),
  // Which Cash / Bank / wallet account (client request 2026-12-18). Blank = main.
  accountId: z.string().optional(),
  note: z.string().optional(),
  chequeNumber: z.string().trim().optional(),
  chequeBank: z.string().trim().optional(),
  // Set by the form after the user has seen the "more than they owe" warning.
  confirmOverpay: z.string().optional(),
});

// Lump-sum payment against the customer's balance (spec feature 21).
//
// It may name the bills it was received against (client request 2026-12-08):
// form fields `bill_<invoiceId>` = rupees for that bill. Whatever is not put
// against a bill is an advance, which settles the oldest bills on its own.
export async function recordCustomerPayment(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("customerPay");
    const parsed = paymentSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const { customerId, amountRs, method, accountId, note, chequeNumber, chequeBank, confirmOverpay } = parsed.data;
    const amountPaisa = rupeesToPaisa(amountRs);

    const customer = await prisma.customer.findUnique({ where: { id: customerId }, select: { name: true } });
    if (!customer) return { ok: false, error: "Customer not found." };

    const links: { invoiceId: string; amountPaisa: number }[] = [];
    for (const [key, value] of formData.entries()) {
      if (!key.startsWith("bill_")) continue;
      const rs = Number(value);
      if (!Number.isFinite(rs) || rs < 0) return { ok: false, error: "A bill amount is not a valid number." };
      const paisa = rupeesToPaisa(rs);
      if (paisa > 0) links.push({ invoiceId: key.slice(5), amountPaisa: paisa });
    }
    const linkedTotal = links.reduce((s, l) => s + l.amountPaisa, 0);
    if (linkedTotal > amountPaisa) {
      return { ok: false, error: `The bills add up to ${formatPKR(linkedTotal)}, more than the ${formatPKR(amountPaisa)} received.` };
    }
    let billNos: number[] = [];
    if (links.length > 0) {
      const bills = await prisma.invoice.findMany({
        where: { id: { in: links.map((l) => l.invoiceId) } },
        select: {
          id: true,
          number: true,
          discountPaisa: true,
          customerId: true,
          status: true,
          items: { select: { qtyMilli: true, ratePaisa: true, isSample: true } },
          payments: { select: { amountPaisa: true, cheque: { select: { status: true } } } },
          allocations: {
            select: { amountPaisa: true, payment: { select: { amountPaisa: true, reversedAt: true, cheque: { select: { status: true } } } } },
          },
        },
      });
      const byId = new Map(bills.map((b) => [b.id, b]));
      for (const l of links) {
        const b = byId.get(l.invoiceId);
        if (!b || b.customerId !== customerId) return { ok: false, error: "One of the bills is not this customer's. Refresh the page." };
        if (b.status !== "ACTIVE") return { ok: false, error: `Bill #${b.number} is not an active bill.` };
        // What the bill still owes before any unlinked advance is applied: money
        // taken at billing (bounced cheques excluded) and links from payments
        // that still count.
        const owing =
          docTotal(b) -
          sumPaid(b.payments) -
          b.allocations.filter((a) => paymentCounts(a.payment)).reduce((s, a) => s + a.amountPaisa, 0);
        if (l.amountPaisa > owing) {
          return { ok: false, error: `Bill #${b.number} only owes ${formatPKR(Math.max(0, owing))}.` };
        }
      }
      billNos = links.map((l) => byId.get(l.invoiceId)!.number);
    }
    if (!confirmOverpay) {
      const overpay = overpaymentWarning(customer.name, await getCustomerBalance(customerId), amountPaisa);
      if (overpay) return { ok: false, overpay };
    }

    const payment = await prisma.$transaction(
      (tx) =>
        recordCustomerPaymentTx(tx, {
          customerId,
          customerName: customer.name,
          amountPaisa,
          method,
          accountId: method === "CHEQUE" ? null : accountId || null,
          note,
          chequeNumber,
          chequeBank,
          allocations: links,
        }),
      TX_OPTIONS
    );

    await audit(
      { id: user.id, username: user.username },
      "PAYMENT_CREATE",
      "Payment",
      payment.id,
      `Payment from ${customer.name} — ${formatPKR(amountPaisa)} (${method.toLowerCase()})` +
        (billNos.length ? ` against bill ${billNos.map((n) => `#${n}`).join(", ")}` : "") +
        (billNos.length && amountPaisa > linkedTotal ? `, ${formatPKR(amountPaisa - linkedTotal)} advance` : "")
    );

    revalidatePath("/customers");
    revalidatePath(`/customers/${customerId}`);
    revalidatePath("/aging");
    revalidatePath("/billing");
    revalidatePath("/cheques");
    revalidatePath("/cash-bank");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

// Undo a lump-sum payment entered by mistake (Reverse payments) — the money goes back
// out of its account and the customer owes it again. See reverseCustomerPaymentTx.
export async function reverseCustomerPayment(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("customerReverse");
    const paymentId = String(formData.get("paymentId") ?? "");
    if (!paymentId) return { ok: false, error: "Payment not found" };
    const reason = String(formData.get("reason") ?? "").trim();
    if (!reason) return { ok: false, error: "Give a reason for reversing this payment." };

    const result = await prisma.$transaction((tx) => reverseCustomerPaymentTx(tx, paymentId, { userId: user.id, reason }), TX_OPTIONS);
    if (!result.ok) return { ok: false, error: result.error };

    await audit(
      { id: user.id, username: user.username },
      "PAYMENT_REVERSE",
      "Payment",
      paymentId,
      `Reversed a ${formatPKR(result.amountPaisa)} ${result.method.toLowerCase()} payment — ${reason}`
    );

    revalidatePath("/customers");
    revalidatePath(`/customers/${result.customerId}`);
    revalidatePath("/billing");
    revalidatePath("/cheques");
    revalidatePath("/cash-bank");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

const unlinkSchema = z.object({
  allocationId: z.string().min(1),
  mode: z.enum(["ADVANCE", "REDUCE"]),
});

// Take one bill off a payment (client request 2026-12-08). "Keep as advance"
// only moves which bill the money settles, so anyone who takes payments may do
// it. "Reduce" reverses the payment and re-enters it smaller (money goes back
// out), so it needs Reverse payments too. See removeBillFromPaymentTx.
export async function removeBillFromPayment(input: unknown): Promise<ActionResult> {
  return safeAction(async () => {
    const parsed = unlinkSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: "Invalid request." };
    const { allocationId, mode } = parsed.data;
    const user = await requirePermApi("customerPay");
    if (mode === "REDUCE") await requirePermApi("customerReverse");

    const result = await prisma.$transaction(
      (tx) => removeBillFromPaymentTx(tx, allocationId, mode, { userId: user.id }),
      TX_OPTIONS
    );
    if (!result.ok) return { ok: false, error: result.error };

    const left = result.paymentPaisa - result.billPaisa;
    await audit(
      { id: user.id, username: user.username },
      mode === "ADVANCE" ? "PAYMENT_UNLINK" : "PAYMENT_REDUCE",
      "Payment",
      allocationId,
      mode === "ADVANCE"
        ? `Took bill #${result.billNo} off ${result.customerName}'s payment of ${formatPKR(result.paymentPaisa)}; ${formatPKR(result.billPaisa)} kept as advance`
        : `Took bill #${result.billNo} off ${result.customerName}'s payment of ${formatPKR(result.paymentPaisa)}: reversed it` +
            (left > 0 ? ` and re-entered ${formatPKR(left)}` : "")
    );

    revalidatePath("/customers");
    revalidatePath(`/customers/${result.customerId}`);
    revalidatePath("/aging");
    revalidatePath("/billing");
    revalidatePath("/cash-bank");
    return {
      ok: true,
      message: mode === "ADVANCE" ? "Bill taken off. The money stays as advance." : "Bill taken off: payment reversed and re-entered smaller.",
    };
}, (error) => ({ ok: false, error }));
}

const linkSchema = z.object({
  paymentId: z.string().min(1),
  invoiceId: z.string().min(1),
  amountRs: z.coerce.number().positive("Enter an amount more than zero."),
});

// Put a payment's advance against a bill (client request 2026-12-09): for money
// saved without ticking a bill. Only the link is added, no money moves and the
// payment keeps its date, so anyone who takes payments may do it. See addBillToPaymentTx.
export async function addBillToPayment(input: unknown): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("customerPay");
    const parsed = linkSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid request." };
    const { paymentId, invoiceId, amountRs } = parsed.data;

    const result = await prisma.$transaction(
      (tx) => addBillToPaymentTx(tx, { paymentId, invoiceId, amountPaisa: rupeesToPaisa(amountRs) }),
      TX_OPTIONS
    );
    if (!result.ok) return { ok: false, error: result.error };

    await audit(
      { id: user.id, username: user.username },
      "PAYMENT_LINK",
      "Payment",
      paymentId,
      `Put ${formatPKR(result.amountPaisa)} of ${result.customerName}'s payment of ${formatPKR(result.paymentPaisa)} against bill #${result.billNo}`
    );

    revalidatePath("/customers");
    revalidatePath(`/customers/${result.customerId}`);
    revalidatePath("/aging");
    revalidatePath("/billing");
    refresh();
    return { ok: true, message: `Put against bill #${result.billNo}.` };
}, (error) => ({ ok: false, error }));
}
