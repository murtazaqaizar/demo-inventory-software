"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { safeAction } from "@/lib/action-errors";
import { TX_OPTIONS } from "@/lib/tx";
import { requirePermApi } from "@/lib/guards";
import { formatPKR, rupeesToPaisa } from "@/lib/money";
import { can } from "@/lib/permissions";
import { audit } from "@/lib/audit";
import { supplierHasHistory } from "@/lib/suppliers";

export type ActionResult = { ok: boolean; error?: string; message?: string };

const supplierSchema = z.object({
  name: z.string().min(1, "Name is required"),
  phone: z.string().optional(),
  notes: z.string().optional(),
});

export async function createSupplier(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("suppliers"); // money side: owner, or staff ticked for it
    const parsed = supplierSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const supplier = await prisma.supplier.create({
      data: {
        name: parsed.data.name,
        phone: parsed.data.phone || null,
        notes: parsed.data.notes || null,
      },
    });
    await audit(
      { id: user.id, username: user.username },
      "SUPPLIER_CREATE",
      "Supplier",
      supplier.id,
      `Added supplier ${supplier.name}`
    );
    revalidatePath("/suppliers");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

// --- Edit an existing supplier -------------------------------------------
const editSchema = supplierSchema.extend({ supplierId: z.string().min(1) });

export async function updateSupplier(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("suppliers");
    const parsed = editSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const d = parsed.data;

    const existing = await prisma.supplier.findUnique({ where: { id: d.supplierId } });
    if (!existing) return { ok: false, error: "Supplier not found" };

    await prisma.supplier.update({
      where: { id: d.supplierId },
      data: {
        name: d.name,
        phone: d.phone || null,
        notes: d.notes || null,
      },
    });

    await audit(
      { id: user.id, username: user.username },
      "SUPPLIER_EDIT",
      "Supplier",
      d.supplierId,
      `Edited supplier ${existing.name}${existing.name !== d.name ? ` → ${d.name}` : ""}`
    );
    revalidatePath("/suppliers");
    revalidatePath("/purchases");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

// --- Delete a supplier ----------------------------------------------------
// Hard-delete only when the supplier has never been used; otherwise hide it so
// purchases, payables and landed-cost history stay intact.
export async function deleteSupplier(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("suppliers");
    const supplierId = String(formData.get("supplierId") ?? "");
    if (!supplierId) return { ok: false, error: "Missing supplier" };

    const supplier = await prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier) return { ok: false, error: "Supplier not found" };

    if (await supplierHasHistory(prisma, supplierId)) {
      await prisma.supplier.update({ where: { id: supplierId }, data: { active: false } });
      await audit(
        { id: user.id, username: user.username },
        "SUPPLIER_HIDE",
        "Supplier",
        supplierId,
        `Hid supplier ${supplier.name} (has purchase/payable history)`
      );
      revalidatePath("/suppliers");
      return {
        ok: true,
        message: `${supplier.name} had purchases or payments, so it was hidden instead of deleted.`,
      };
    }

    await prisma.supplier.delete({ where: { id: supplierId } });
    await audit(
      { id: user.id, username: user.username },
      "SUPPLIER_DELETE",
      "Supplier",
      supplierId,
      `Deleted supplier ${supplier.name}`
    );
    revalidatePath("/suppliers");
    return { ok: true, message: `${supplier.name} deleted.` };
}, (error) => ({ ok: false, error }));
}

// Bring a hidden supplier back.
export async function restoreSupplier(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    await requirePermApi("suppliers");
    const supplierId = String(formData.get("supplierId") ?? "");
    if (!supplierId) return { ok: false, error: "Missing supplier" };
    await prisma.supplier.update({ where: { id: supplierId }, data: { active: true } });
    revalidatePath("/suppliers");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

const paymentSchema = z.object({
  supplierId: z.string().min(1),
  amountRs: z.coerce.number().positive("Enter an amount"),
  // Paid from (client request 2026-12-08). Cash was the only choice before.
  method: z.enum(["CASH", "BANK"]).default("CASH"),
  note: z.string().optional(),
});

// Payment to a supplier reduces the payable (spec feature 10) and takes the
// money out of Cash in Hand or the Bank. It may name the credit purchases it
// covers (form fields `purchase_<purchaseId>` = rupees); the rest is an advance.
export async function recordSupplierPayment(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("suppliers");
    const parsed = paymentSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const { supplierId, method, note } = parsed.data;
    const amountPaisa = rupeesToPaisa(parsed.data.amountRs);

    const links: { purchaseId: string; amountPaisa: number }[] = [];
    for (const [key, value] of formData.entries()) {
      if (!key.startsWith("purchase_")) continue;
      const rs = Number(value);
      if (!Number.isFinite(rs) || rs < 0) return { ok: false, error: "A purchase amount is not a valid number." };
      const paisa = rupeesToPaisa(rs);
      if (paisa > 0) links.push({ purchaseId: key.slice(9), amountPaisa: paisa });
    }
    const linkedTotal = links.reduce((s, l) => s + l.amountPaisa, 0);
    if (linkedTotal > amountPaisa) {
      return { ok: false, error: `The purchases add up to ${formatPKR(linkedTotal)}, more than the ${formatPKR(amountPaisa)} paid.` };
    }

    let purchaseNos: number[] = [];
    if (links.length > 0) {
      const purchases = await prisma.purchase.findMany({
        where: { id: { in: links.map((l) => l.purchaseId) } },
        select: {
          id: true,
          number: true,
          supplierId: true,
          ledgerEntries: { where: { direction: "CHARGE" }, select: { amountPaisa: true } },
          supplierPaid: { select: { amountPaisa: true } },
        },
      });
      const byId = new Map(purchases.map((p) => [p.id, p]));
      for (const l of links) {
        const p = byId.get(l.purchaseId);
        if (!p || p.supplierId !== supplierId) return { ok: false, error: "One of the purchases is not this supplier's. Refresh the page." };
        const owing =
          p.ledgerEntries.reduce((s, e) => s + e.amountPaisa, 0) - p.supplierPaid.reduce((s, a) => s + a.amountPaisa, 0);
        if (l.amountPaisa > owing) return { ok: false, error: `Purchase #${p.number} only owes ${formatPKR(Math.max(0, owing))}.` };
      }
      purchaseNos = links.map((l) => byId.get(l.purchaseId)!.number);
    }

    const supplier = await prisma.supplier.findUnique({ where: { id: supplierId }, select: { name: true } });
    const supplierName = supplier?.name ?? "supplier";
    const againstWords = purchaseNos.length ? ` (purchase ${purchaseNos.map((n) => `#${n}`).join(", ")})` : "";

    const entry = await prisma.$transaction(async (tx) => {
      // Reduce the payable (feature 10) ...
      const entry = await tx.supplierLedgerEntry.create({
        data: {
          supplierId,
          direction: "PAYMENT",
          amountPaisa,
          method,
          note: note || "Payment",
          allocations: { create: links },
        },
      });
      // ... and take the money out of the account it was paid from (feature 24).
      const account = await tx.moneyAccount.findFirst({ where: { kind: method }, orderBy: { createdAt: "asc" } });
      if (account) {
        await tx.moneyMovement.create({
          data: {
            accountId: account.id,
            type: "SUPPLIER_PAYMENT",
            amountPaisa: -amountPaisa,
            note: `Paid ${supplierName}${againstWords}`,
            supplierEntryId: entry.id,
          },
        });
      }
      return entry;
    }, TX_OPTIONS);

    await audit(
      user,
      "SUPPLIER_PAYMENT",
      "SupplierLedgerEntry",
      entry.id,
      `Paid ${supplierName} ${formatPKR(amountPaisa)} from ${method === "CASH" ? "cash" : "bank"}` +
        (purchaseNos.length ? ` against purchase ${purchaseNos.map((n) => `#${n}`).join(", ")}` : "") +
        (purchaseNos.length && amountPaisa > linkedTotal ? `, ${formatPKR(amountPaisa - linkedTotal)} advance` : "")
    );

    revalidatePath("/suppliers");
    revalidatePath(`/suppliers/${supplierId}`);
    revalidatePath("/cash-bank");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}

const unlinkSchema = z.object({
  allocationId: z.string().min(1),
  mode: z.enum(["ADVANCE", "REDUCE"]),
});

// Take one purchase off a supplier payment. Chosen each time:
//   ADVANCE — the money really went to the supplier; it stays as an advance.
//   REDUCE  — that part was not paid; the payment shrinks and the money goes
//             back into the account it came from. Needs Cash & Bank access.
export async function removePurchaseFromSupplierPayment(input: unknown): Promise<ActionResult> {
  return safeAction(async () => {
    const user = await requirePermApi("suppliers");
    const parsed = unlinkSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: "Invalid request." };
    const { allocationId, mode } = parsed.data;
    if (mode === "REDUCE" && !can(user.access, "cashBank")) {
      return { ok: false, error: "Reducing a payment changes Cash & Bank. Ask the owner." };
    }

    const alloc = await prisma.supplierPaymentAllocation.findUnique({
      where: { id: allocationId },
      include: {
        purchase: { select: { number: true } },
        entry: { include: { supplier: { select: { id: true, name: true } }, moneyMoves: { select: { id: true } } } },
      },
    });
    if (!alloc) return { ok: false, error: "That purchase is no longer on this payment. Refresh the page." };
    const { entry } = alloc;
    const left = entry.amountPaisa - alloc.amountPaisa;

    await prisma.$transaction(async (tx) => {
      await tx.supplierPaymentAllocation.delete({ where: { id: alloc.id } });
      if (mode === "ADVANCE") return;

      if (left > 0) {
        await tx.supplierLedgerEntry.update({ where: { id: entry.id }, data: { amountPaisa: left } });
      }
      if (entry.moneyMoves.length > 0) {
        // The payment's own movement follows it (deleting the entry cascades).
        if (left > 0) {
          await tx.moneyMovement.updateMany({ where: { supplierEntryId: entry.id }, data: { amountPaisa: -left } });
        }
      } else {
        // A payment from before movements were linked: put the money back with a
        // new movement in the account it was paid from (older payments = cash).
        const account = await tx.moneyAccount.findFirst({ where: { kind: entry.method ?? "CASH" }, orderBy: { createdAt: "asc" } });
        if (account) {
          await tx.moneyMovement.create({
            data: {
              accountId: account.id,
              type: "SUPPLIER_PAYMENT",
              amountPaisa: alloc.amountPaisa,
              note: `Supplier payment reduced: purchase #${alloc.purchase.number} taken off (${entry.supplier.name})`,
            },
          });
        }
      }
      if (left <= 0) await tx.supplierLedgerEntry.delete({ where: { id: entry.id } });
    }, TX_OPTIONS);

    await audit(
      user,
      mode === "ADVANCE" ? "SUPPLIER_PAYMENT_UNLINK" : "SUPPLIER_PAYMENT_REDUCE",
      "SupplierLedgerEntry",
      entry.id,
      mode === "ADVANCE"
        ? `Took purchase #${alloc.purchase.number} off a ${formatPKR(entry.amountPaisa)} payment to ${entry.supplier.name}; ${formatPKR(alloc.amountPaisa)} kept as advance`
        : `Took purchase #${alloc.purchase.number} off a payment to ${entry.supplier.name}; payment reduced by ${formatPKR(alloc.amountPaisa)} to ${formatPKR(Math.max(0, left))}`
    );

    revalidatePath("/suppliers");
    revalidatePath(`/suppliers/${entry.supplier.id}`);
    revalidatePath("/cash-bank");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}
