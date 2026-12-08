"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { safeAction } from "@/lib/action-errors";
import { TX_OPTIONS } from "@/lib/tx";
import { requireOwnerApi, requirePermApi } from "@/lib/guards";
import { formatPKR, rupeesToPaisa } from "@/lib/money";
import { sumLines } from "@/lib/receivables";
import { can } from "@/lib/permissions";
import { audit } from "@/lib/audit";

export type ActionResult = { ok: boolean; error?: string; message?: string };

const customerSchema = z.object({
  name: z.string().min(1, "Name is required"),
  phone: z.string().optional(),
  openingBalanceRs: z.coerce.number().min(0).default(0),
  creditLimitRs: z.coerce.number().min(0).default(0),
});

export async function createCustomer(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("customers"); // staff can add customers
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
    const user = await requirePermApi("customers");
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
    await requireOwnerApi();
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
    await requireOwnerApi();
    const customerId = String(formData.get("customerId") ?? "");
    if (!customerId) return { ok: false, error: "Missing customer" };
    await prisma.customer.update({ where: { id: customerId }, data: { active: true } });
    revalidatePath("/customers");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

// PERMANENT delete — the customer and ALL their bills, payments and returns are
// erased for good. Owner-only, confirmed in the UI. Stock and cash are left as-is
// (those already happened); void the bills first if you want them reversed.
export async function permanentlyDeleteCustomer(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const actor = await requireOwnerApi();
    const customerId = String(formData.get("customerId") ?? "");
    if (!customerId) return { ok: false, error: "Missing customer" };

    const customer = await prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer) return { ok: false, error: "Customer not found" };
    if (customer.isCashCustomer) return { ok: false, error: "The Cash Sale customer cannot be deleted" };

    await prisma.$transaction(async (tx) => {
      const invoices = await tx.invoice.findMany({ where: { customerId }, select: { id: true } });
      const creditNotes = await tx.creditNote.findMany({ where: { customerId }, select: { id: true } });
      const invIds = invoices.map((i) => i.id);
      const cnIds = creditNotes.map((c) => c.id);

      // Keep the stock movements as historical fact — just unlink them from the deleted docs.
      await tx.stockMovement.updateMany({
        where: { OR: [{ invoiceId: { in: invIds } }, { creditNoteId: { in: cnIds } }] },
        data: { invoiceId: null, creditNoteId: null },
      });

      // Delete records (invoice items/payments and credit-note items cascade automatically).
      await tx.invoice.deleteMany({ where: { customerId } });
      await tx.payment.deleteMany({ where: { customerId } });
      await tx.creditNote.deleteMany({ where: { customerId } });
      await tx.customerProductPrice.deleteMany({ where: { customerId } });
      await tx.customer.delete({ where: { id: customerId } });
    }, TX_OPTIONS);

    await audit(
      { id: actor.id, username: actor.username },
      "CUSTOMER_PURGE",
      "Customer",
      customerId,
      `Permanently deleted customer “${customer.name}” and all their bills`
    );
    revalidatePath("/customers");
    revalidatePath("/aging");
    revalidatePath("/billing");
    return { ok: true, message: `${customer.name} and all their records were permanently deleted.` };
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
  note: z.string().optional(),
});

// Lump-sum payment against the customer's balance (spec feature 21).
//
// It may name the bills it was received against (client request 2026-12-08):
// form fields `bill_<invoiceId>` = rupees for that bill. Whatever is not put
// against a bill is an advance, which settles the oldest bills on its own.
export async function recordCustomerPayment(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("customers");
    const parsed = paymentSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const { customerId, amountRs, method, note } = parsed.data;
    const amountPaisa = rupeesToPaisa(amountRs);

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
          customerId: true,
          status: true,
          items: { select: { qtyMilli: true, ratePaisa: true, isSample: true } },
          payments: { select: { amountPaisa: true } },
          allocations: { select: { amountPaisa: true } },
        },
      });
      const byId = new Map(bills.map((b) => [b.id, b]));
      for (const l of links) {
        const b = byId.get(l.invoiceId);
        if (!b || b.customerId !== customerId) return { ok: false, error: "One of the bills is not this customer's. Refresh the page." };
        if (b.status !== "ACTIVE") return { ok: false, error: `Bill #${b.number} is not an active bill.` };
        // What the bill still owes before any unlinked advance is applied.
        const owing =
          sumLines(b.items) -
          b.payments.reduce((s, p) => s + p.amountPaisa, 0) -
          b.allocations.reduce((s, a) => s + a.amountPaisa, 0);
        if (l.amountPaisa > owing) {
          return { ok: false, error: `Bill #${b.number} only owes ${formatPKR(Math.max(0, owing))}.` };
        }
      }
      billNos = links.map((l) => byId.get(l.invoiceId)!.number);
    }

    const payment = await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.create({
        data: {
          customerId,
          amountPaisa,
          method,
          note: note || "Payment received",
          allocations: { create: links },
        },
      });
      // Cash/online receipts move money into an account (feature 24). Cheque payments
      // are tracked via the cheque register (Step 12) and clear later.
      if (method === "CASH" || method === "ONLINE") {
        const kind = method === "CASH" ? "CASH" : "BANK";
        const account = await tx.moneyAccount.findFirst({ where: { kind } });
        if (account) {
          await tx.moneyMovement.create({
            data: {
              accountId: account.id,
              type: "CUSTOMER_PAYMENT",
              amountPaisa,
              note: `Payment from customer`,
            },
          });
        }
      }
      return payment;
    }, TX_OPTIONS);

    const customer = await prisma.customer.findUnique({ where: { id: customerId }, select: { name: true } });
    await audit(
      user,
      "PAYMENT_RECEIVE",
      "Payment",
      payment.id,
      `${formatPKR(amountPaisa)} ${method.toLowerCase()} from ${customer?.name ?? "customer"}` +
        (billNos.length ? ` against bill ${billNos.map((n) => `#${n}`).join(", ")}` : "") +
        (amountPaisa > linkedTotal && billNos.length ? `, ${formatPKR(amountPaisa - linkedTotal)} advance` : "")
    );

    revalidatePath("/customers");
    revalidatePath(`/customers/${customerId}`);
    revalidatePath("/aging");
    revalidatePath("/billing");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

const unlinkSchema = z.object({
  allocationId: z.string().min(1),
  mode: z.enum(["ADVANCE", "REDUCE"]),
});

// Take one bill off a payment (client request 2026-12-08), e.g. it was added by
// mistake or twice. Chosen each time:
//   ADVANCE — the customer really paid it; the money stays on their account and
//             settles their oldest bills.
//   REDUCE  — the customer didn't pay that part; the payment shrinks by the
//             bill's share and, for cash/online, the money comes back out of
//             Cash in Hand / Bank. Needs Cash & Bank access as well.
export async function removeBillFromPayment(input: unknown): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("customers");
    const parsed = unlinkSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: "Invalid request." };
    const { allocationId, mode } = parsed.data;
    if (mode === "REDUCE" && !can(user.access, "cashBank")) {
      return { ok: false, error: "Reducing a payment changes Cash & Bank. Ask the owner." };
    }

    const alloc = await prisma.paymentAllocation.findUnique({
      where: { id: allocationId },
      include: {
        invoice: { select: { number: true } },
        payment: { include: { customer: { select: { id: true, name: true } } } },
      },
    });
    if (!alloc) return { ok: false, error: "That bill is no longer on this payment. Refresh the page." };
    const { payment } = alloc;
    const billNo = alloc.invoice.number;

    await prisma.$transaction(async (tx) => {
      await tx.paymentAllocation.delete({ where: { id: alloc.id } });
      if (mode === "ADVANCE") return;

      const left = payment.amountPaisa - alloc.amountPaisa;
      if (left > 0) {
        await tx.payment.update({ where: { id: payment.id }, data: { amountPaisa: left } });
      } else {
        await tx.payment.delete({ where: { id: payment.id } });
      }
      if (payment.method === "CASH" || payment.method === "ONLINE") {
        const kind = payment.method === "CASH" ? "CASH" : "BANK";
        const account = await tx.moneyAccount.findFirst({ where: { kind } });
        if (account) {
          await tx.moneyMovement.create({
            data: {
              accountId: account.id,
              type: "CUSTOMER_PAYMENT",
              amountPaisa: -alloc.amountPaisa,
              note: `Payment reduced: bill #${billNo} taken off (${payment.customer.name})`,
            },
          });
        }
      }
    }, TX_OPTIONS);

    await audit(
      user,
      mode === "ADVANCE" ? "PAYMENT_UNLINK" : "PAYMENT_REDUCE",
      "Payment",
      payment.id,
      mode === "ADVANCE"
        ? `Took bill #${billNo} off ${payment.customer.name}'s payment of ${formatPKR(payment.amountPaisa)}; ${formatPKR(alloc.amountPaisa)} kept as advance`
        : `Took bill #${billNo} off ${payment.customer.name}'s payment; payment reduced by ${formatPKR(alloc.amountPaisa)} to ${formatPKR(payment.amountPaisa - alloc.amountPaisa)}`
    );

    revalidatePath("/customers");
    revalidatePath(`/customers/${payment.customer.id}`);
    revalidatePath("/aging");
    revalidatePath("/billing");
    revalidatePath("/cash-bank");
    return { ok: true, message: mode === "ADVANCE" ? "Bill taken off. The money stays as advance." : "Bill taken off and the payment reduced." };
}, (error) => ({ ok: false, error }));
}
