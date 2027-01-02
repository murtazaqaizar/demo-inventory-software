// Excel import of old paper bills — the DATABASE side (client request 2026-12-05).
// The rules live in old-bill-import.ts; this loads what they compare against,
// writes a plan all or nothing, and undoes an import.

import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { SaveRefused } from "@/lib/action-errors";
import { formatPKR } from "@/lib/money";
import { oldBillsMoneyWarning } from "@/lib/old-bill-money";
import { TX_OPTIONS } from "@/lib/tx";
import { PRODUCT_INCLUDE } from "@/lib/products";
import { productLabel } from "@/lib/product-label";
import { colorsOf } from "@/lib/variants";
import { unitOf } from "@/lib/qty";
import { dateFromInput, todayInputValue } from "@/lib/dates";
import type { BillCatalog, BillImportPlan } from "@/lib/old-bill-import";
import { booksClosedThrough } from "@/lib/period";

type Db = Prisma.TransactionClient | typeof prisma;

/** Everything planBillImport compares the sheet against. */
export async function loadBillCatalog(db: Db = prisma): Promise<BillCatalog> {
  const [units, customers, products, oldBills] = await Promise.all([
    db.unit.findMany({ select: { id: true, name: true, short: true, decimals: true } }),
    db.customer.findMany({ select: { id: true, name: true, phone: true, isCashCustomer: true } }),
    // Inactive products too: an old bill may well name something no longer sold.
    db.product.findMany({ include: PRODUCT_INCLUDE }),
    db.invoice.findMany({
      where: { isOld: true, oldBillNo: { not: null }, status: { not: "VOIDED" } },
      select: { oldBillNo: true, number: true },
    }),
  ]);
  const existingOldBills: Record<string, number> = {};
  for (const b of oldBills) existingOldBills[b.oldBillNo!.trim().toLowerCase()] = b.number;
  return {
    units,
    customers,
    products: products.map((p) => {
      const unit = unitOf(p);
      return {
        id: p.id,
        code: p.code,
        label: productLabel(p),
        unit: unit.short,
        unitDecimals: unit.decimals,
        costPaisa: p.latestCostPaisa,
        colors: colorsOf(p).map((c) => ({ id: c.id, name: c.name })),
      };
    }),
    existingOldBills,
    today: todayInputValue(),
  };
}

const CHUNK = 500;
function chunks<T>(xs: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += CHUNK) out.push(xs.slice(i, i + CHUNK));
  return out;
}

export type BillImportResult = {
  importId: string;
  bills: number;
  customers: number;
  firstNumber: number;
  lastNumber: number;
};

/**
 * Write a plan that passed planBillImport, all or nothing. A fixed number of
 * statements whatever the size (bills, lines, payments each in 500-row chunks):
 * one INSERT per bill would take minutes on hosted Postgres.
 *
 * `oldMoney`: nothing was written, because an opening balance may already hold
 * what these bills were paid. Ask, then call again with `confirmOldMoney`.
 */
export async function applyBillImport(
  plan: BillImportPlan,
  meta: { fileName: string; userId: string; username: string; confirmOldMoney: boolean }
): Promise<BillImportResult | { oldMoney: string }> {
  if (!plan.canImport) throw new Error("applyBillImport called with a plan that can't be imported");
  return prisma.$transaction(
    async (tx) => {
      const low = (s: string) => s.toLowerCase();

      // 0. One import at a time. The plan was made before this transaction, so look
      // again for what someone else may have entered since.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('old-bill-import'))`;
      const names = plan.bills.flatMap((b) => ("create" in b.customer ? [low(b.customer.create)] : []));
      const [since] = await tx.$queryRaw<{ found: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM "Invoice"
          WHERE "isOld" AND "status" <> 'VOIDED' AND LOWER(TRIM("oldBillNo")) = ANY(${plan.bills.map((b) => low(b.oldBillNo))})
        ) OR EXISTS (
          SELECT 1 FROM "Customer" WHERE LOWER(REGEXP_REPLACE(TRIM("name"), '\\s+', ' ', 'g')) = ANY(${names})
        ) AS "found"
      `;
      if (since.found) {
        throw new SaveRefused("Someone else just entered some of these bills or customers. Nothing was saved. Upload the file again to see what is left.");
      }

      const paid = plan.bills.filter((b) => b.paidPaisa > 0 && b.method);
      if (!meta.confirmOldMoney) {
        const oldMoney = await oldBillsMoneyWarning(
          paid.map((b) => ({ date: dateFromInput(b.date) ?? new Date(), payments: [{ method: b.method!, amountPaisa: b.paidPaisa }] })),
          tx
        );
        if (oldMoney) return { oldMoney };
      }

      // 1. New customers, one INSERT.
      const toCreate = new Map<string, { name: string; phone: string | null }>();
      for (const b of plan.bills) {
        if ("create" in b.customer && !toCreate.has(low(b.customer.create))) {
          toCreate.set(low(b.customer.create), { name: b.customer.create, phone: b.customer.phone });
        }
      }
      const newCustomers = toCreate.size
        ? await tx.customer.createManyAndReturn({ data: [...toCreate.values()], select: { id: true, name: true } })
        : [];
      const customerId = new Map(newCustomers.map((c) => [low(c.name), c.id]));
      const idOf = (b: BillImportPlan["bills"][number]) => {
        if ("id" in b.customer) return b.customer.id;
        const id = customerId.get(low(b.customer.create));
        if (!id) throw new Error(`Import: customer "${b.customer.create}" was not created`);
        return id;
      };

      // 2. The import record, so undo knows what this import added.
      const record = await tx.billImport.create({
        data: {
          fileName: meta.fileName.slice(0, 200),
          username: meta.username,
          billCount: plan.bills.length,
          customerIds: newCustomers.map((c) => c.id),
          movementIds: [],
        },
        select: { id: true },
      });

      // 3. The bills. Matched back by old bill number (unique within a plan).
      const dates = new Map(plan.bills.map((b) => [low(b.oldBillNo), dateFromInput(b.date)]));
      const created: { id: string; number: number; oldBillNo: string | null }[] = [];
      for (const part of chunks(plan.bills)) {
        created.push(
          ...(await tx.invoice.createManyAndReturn({
            data: part.map((b) => ({
              customerId: idOf(b),
              method: b.paidPaisa > 0 ? b.method! : b.totalPaisa > 0 ? ("UDHAAR" as const) : ("CASH" as const),
              notes: b.notes,
              createdById: meta.userId,
              date: dates.get(low(b.oldBillNo)),
              isOld: true,
              oldBillNo: b.oldBillNo,
              status: b.recordOnly ? ("RECORD" as const) : ("ACTIVE" as const),
              importId: record.id,
            })),
            select: { id: true, number: true, oldBillNo: true },
          }))
        );
      }
      const invoiceOf = new Map(created.map((c) => [low(c.oldBillNo ?? ""), c]));
      const inv = (b: BillImportPlan["bills"][number]) => {
        const c = invoiceOf.get(low(b.oldBillNo));
        if (!c) throw new Error(`Import: old bill ${b.oldBillNo} was not created`);
        return c;
      };

      // 4. Their lines. No stock movement: an old bill's goods left long ago.
      const items = plan.bills.flatMap((b) =>
        b.items.map((it) => ({
          invoiceId: inv(b).id,
          productId: it.productId,
          description: it.description,
          unit: it.unit,
          colorId: it.colorId,
          qtyMilli: it.qtyMilli,
          ratePaisa: it.ratePaisa,
          unitCostPaisa: it.unitCostPaisa,
          isSample: false,
        }))
      );
      for (const part of chunks(items)) await tx.invoiceItem.createMany({ data: part });

      // 5. What was paid: a cash / bank row on the bill's date, and the payment row.
      const movementIds: string[] = [];
      if (paid.length) {
        // The main account of each kind is the oldest, as everywhere else. It is kept on
        // the payment too, so a later edit or void takes the money out of the same one.
        const accounts = await tx.moneyAccount.findMany({
          where: { kind: { in: ["CASH", "BANK"] } },
          orderBy: { createdAt: "asc" },
          select: { id: true, kind: true },
        });
        const accountFor = (method: "CASH" | "ONLINE") => {
          const a = accounts.find((x) => x.kind === (method === "CASH" ? "CASH" : "BANK"));
          if (!a) throw new Error(`No ${method === "CASH" ? "cash" : "bank"} account to record the payments in.`);
          return a.id;
        };
        for (const part of chunks(paid)) {
          const rows = await tx.moneyMovement.createManyAndReturn({
            data: part.map((b) => ({
              accountId: accountFor(b.method!),
              type: "SALE_RECEIPT" as const,
              amountPaisa: b.paidPaisa,
              note: `Invoice #${inv(b).number} (old bill ${b.oldBillNo})`,
              ...(dates.get(low(b.oldBillNo)) ? { date: dates.get(low(b.oldBillNo)) } : {}),
            })),
            select: { id: true },
          });
          movementIds.push(...rows.map((r) => r.id));
          await tx.invoicePayment.createMany({
            data: part.map((b) => ({ invoiceId: inv(b).id, method: b.method!, amountPaisa: b.paidPaisa, accountId: accountFor(b.method!) })),
          });
        }
        await tx.billImport.update({ where: { id: record.id }, data: { movementIds } });
      }

      const numbers = created.map((c) => c.number);
      return {
        importId: record.id,
        bills: created.length,
        customers: newCustomers.length,
        firstNumber: Math.min(...numbers),
        lastNumber: Math.max(...numbers),
      };
    },
    { ...TX_OPTIONS, timeout: 60_000 }
  );
}

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

export type BillUndoBlocker = { code: string; reasons: string[] };
export type BillUndoCheck =
  // `laterPaid`: received against these bills since; it stays with the customers.
  | { ok: true; bills: number; customers: number; laterPaid: string | null; fileName: string; username: string }
  | { ok: false; error: string; blockers?: BillUndoBlocker[] };

/**
 * Can this import be undone? Its bills must be as the import left them: not
 * edited or voided since (each of those wrote cash rows of its own that undo
 * doesn't know about), and no return made against them.
 */
export async function checkBillUndo(importId: string, db: Db = prisma): Promise<BillUndoCheck> {
  const record = await db.billImport.findUnique({ where: { id: importId } });
  if (!record) return { ok: false, error: "That import no longer exists." };
  if (record.undoneAt) return { ok: false, error: "That import has already been undone." };

  const bills = await db.invoice.findMany({
    where: { importId },
    orderBy: { number: "asc" },
    select: { id: true, number: true, oldBillNo: true, status: true, date: true, _count: { select: { creditNotes: true } } },
  });
  // Closed books (accounting P3): bills dated in a closed period stay.
  const through = await booksClosedThrough(db);
  if (through && bills.some((b) => b.date.getTime() <= through.getTime())) {
    const day = through.toLocaleDateString("en-PK", { day: "numeric", month: "short", year: "numeric" });
    return { ok: false, error: `The books are closed up to ${day}, and some of these bills are dated in that period, so this import can't be undone.` };
  }
  const edited = new Set(
    (
      await db.auditLog.findMany({
        where: { action: { in: ["INVOICE_EDIT", "INVOICE_VOID"] }, entityId: { in: bills.map((b) => b.id) } },
        select: { entityId: true },
      })
    ).map((a) => a.entityId)
  );
  const blockers: BillUndoBlocker[] = [];
  for (const b of bills) {
    const reasons = [
      b.status === "VOIDED" && "voided",
      b.status !== "VOIDED" && edited.has(b.id) && "edited",
      b._count.creditNotes > 0 && "has a return",
    ].filter((r): r is string => typeof r === "string");
    if (reasons.length) blockers.push({ code: `#${b.number}${b.oldBillNo ? ` (old ${b.oldBillNo})` : ""}`, reasons });
  }
  if (blockers.length) {
    return {
      ok: false,
      error: `${blockers.length} of these bills ${blockers.length === 1 ? "has" : "have"} been changed since the import, so it can't be undone.`,
      blockers,
    };
  }
  const later = await db.paymentAllocation.aggregate({
    where: {
      invoice: { importId },
      payment: { reversedAt: null, OR: [{ chequeId: null }, { cheque: { status: { not: "BOUNCED" } } }] },
    },
    _sum: { amountPaisa: true },
  });
  const laterPaid = later._sum.amountPaisa ? formatPKR(later._sum.amountPaisa) : null;
  return { ok: true, bills: bills.length, customers: record.customerIds.length, laterPaid, fileName: record.fileName, username: record.username };
}

export type BillUndoResult = { bills: number; customers: number; customersKept: number; fileName: string };

/**
 * Remove what an import added, all or nothing: its bills (lines and payments go
 * with them), the cash / bank rows its payments wrote, and the customers it
 * created — each only if nothing else of theirs exists now.
 */
export async function undoBillImport(
  importId: string,
  username: string
): Promise<Extract<BillUndoCheck, { ok: false }> | ({ ok: true } & BillUndoResult)> {
  return prisma.$transaction(
    async (tx) => {
      // Hold the bills first. Someone voiding, editing or returning one of them right
      // now finishes before the check, or finds it gone: its money can't go out twice.
      await tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "importId" = ${importId} ORDER BY "id" FOR UPDATE`;
      const check = await checkBillUndo(importId, tx);
      if (!check.ok) return check;
      const record = await tx.billImport.findUniqueOrThrow({ where: { id: importId } });

      await tx.moneyMovement.deleteMany({ where: { id: { in: record.movementIds } } });
      const bills = await tx.invoice.deleteMany({ where: { importId } });
      const customers = await tx.customer.deleteMany({
        where: {
          id: { in: record.customerIds },
          invoices: { none: {} },
          payments: { none: {} },
          quotations: { none: {} },
          creditNotes: { none: {} },
          lastPrices: { none: {} },
          openingBalancePaisa: 0,
        },
      });
      await tx.billImport.update({ where: { id: importId }, data: { undoneAt: new Date(), undoneBy: username } });
      return {
        ok: true as const,
        bills: bills.count,
        customers: customers.count,
        customersKept: record.customerIds.length - customers.count,
        fileName: record.fileName,
      };
    },
    { ...TX_OPTIONS, timeout: 60_000 }
  );
}

/** The latest imports, with how many of their bills still exist. */
export async function recentBillImports(take = 10) {
  return prisma.billImport.findMany({
    orderBy: { createdAt: "desc" },
    take,
    select: {
      id: true,
      fileName: true,
      username: true,
      billCount: true,
      createdAt: true,
      undoneAt: true,
      undoneBy: true,
    },
  });
}
