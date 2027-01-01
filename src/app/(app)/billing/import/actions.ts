"use server";

// Excel import of old paper bills — the server actions behind /billing/import
// (client request 2026-12-05). Same shape as the product import:
//   previewBillImport: run the rules, save nothing.
//   runBillImport:     run the rules AGAIN on a fresh snapshot, then write all or
//                      nothing. The preview the browser saw is never trusted.
//
// Needs both Billing and Old bills switched on, checked here and not only by
// hiding the page. Undo: the owner, or whoever made that import.

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { safeAction } from "@/lib/action-errors";
import { ForbiddenError, requirePermApi } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { audit } from "@/lib/audit";
import { formatPKR } from "@/lib/money";
import { planBillImport, MAX_BILL_ROWS, type BillImportPlan, type Sheet } from "@/lib/old-bill-import";
import { closedPeriodError } from "@/lib/period";
import { dateFromInput } from "@/lib/dates";
import {
  applyBillImport,
  checkBillUndo,
  loadBillCatalog,
  undoBillImport,
  type BillImportResult,
  type BillUndoBlocker,
} from "@/lib/old-bill-import-db";

const sheetSchema = z.object({
  headers: z.array(z.string().max(200)).max(60),
  rows: z
    .array(z.object({ line: z.number().int().positive(), cells: z.array(z.string().max(1000)).max(60) }))
    .max(MAX_BILL_ROWS * 4),
});

export type BillPreviewResult = { ok: true; plan: BillImportPlan } | { ok: false; error: string };
export type BillRunResult = { ok: true; result: BillImportResult } | { ok: false; error: string; plan?: BillImportPlan; oldMoney?: string };

async function requireImporter() {
  const user = await requirePermApi("billing");
  if (!can(user.access, "oldBills")) throw new ForbiddenError("You don't have permission to enter old bills. Ask the owner.");
  return user;
}

const READ_ERROR = "That file couldn't be read. Save it again as .xlsx or .csv and retry.";

function parseSheet(input: unknown): Sheet | null {
  const parsed = sheetSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

export async function previewBillImport(input: unknown): Promise<BillPreviewResult> {
  return safeAction(async (): Promise<BillPreviewResult> => {
    await requireImporter();
    const sheet = parseSheet(input);
    if (!sheet) return { ok: false, error: READ_ERROR };
    return { ok: true, plan: planBillImport(sheet, await loadBillCatalog()) };
  }, (error) => ({ ok: false, error }));
}

// `confirmOldMoney`: the person has seen the opening-balance question and said yes.
export async function runBillImport(input: unknown, fileName: unknown, confirmOldMoney: unknown = false): Promise<BillRunResult> {
  return safeAction(async (): Promise<BillRunResult> => {
    const user = await requireImporter();
    const sheet = parseSheet(input);
    if (!sheet) return { ok: false, error: READ_ERROR };
    const name = typeof fileName === "string" && fileName.trim() ? fileName.trim().slice(0, 200) : "(unnamed file)";

    const plan = planBillImport(sheet, await loadBillCatalog());
    if (!plan.canImport) {
      return {
        ok: false,
        error: plan.summary.errorRows
          ? "Some rows have problems (something may have changed since the preview). Fix them and upload again."
          : "Nothing new to import — every old bill in the sheet is already entered.",
        plan,
      };
    }

    // Closed books (accounting P3): no bill may be dated on or before the close.
    const earliest = plan.bills.map((b) => b.date).sort()[0];
    const closed = earliest ? await closedPeriodError(dateFromInput(earliest) ?? new Date(), "An old bill") : null;
    if (closed) return { ok: false, error: closed, plan };

    const result = await applyBillImport(plan, {
      fileName: name,
      userId: user.id,
      username: user.username,
      confirmOldMoney: confirmOldMoney === true,
    });
    if ("oldMoney" in result) return { ok: false, error: `${result.oldMoney} Nothing was saved.`, oldMoney: result.oldMoney, plan };
    const s = plan.summary;
    await audit(
      { id: user.id, username: user.username },
      "OLD_BILL_IMPORT",
      "BillImport",
      result.importId,
      `Imported ${result.bills} old bill${result.bills === 1 ? "" : "s"} from ${name} (${result.bills === 1 ? `#${result.firstNumber}` : `#${result.firstNumber}–#${result.lastNumber}`})` +
        ` — ${formatPKR(s.totalPaisa)} counting, ${formatPKR(s.paidPaisa)} paid` +
        (s.recordOnlyBills ? `, ${s.recordOnlyBills} record only` : "") +
        (result.customers ? `; ${result.customers} new customer${result.customers === 1 ? "" : "s"}` : "") +
        (s.skippedBills ? `; skipped ${s.skippedBills} already entered` : "")
    );

    revalidatePath("/billing");
    revalidatePath("/customers");
    revalidatePath("/cash-bank");
    revalidatePath("/");
    return { ok: true, result };
  }, (error) => ({ ok: false, error }));
}

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

export type BillUndoActionResult = { ok: true; message: string } | { ok: false; error: string; blockers?: BillUndoBlocker[] };

const importIdSchema = z.string().min(1).max(64);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

async function checkFor(importId: unknown) {
  const user = await requireImporter();
  const id = importIdSchema.safeParse(importId);
  if (!id.success) return { user, error: "Unknown import." } as const;
  const check = await checkBillUndo(id.data);
  if (check.ok && user.role !== "OWNER" && check.username !== user.username) {
    return { user, error: `Only the owner or ${check.username}, who made this import, can undo it.` } as const;
  }
  return { user, id: id.data, check } as const;
}

export async function checkBillUndoAction(importId: unknown): Promise<BillUndoActionResult> {
  return safeAction(async (): Promise<BillUndoActionResult> => {
    const c = await checkFor(importId);
    if ("error" in c) return { ok: false, error: c.error! };
    if (!c.check.ok) return c.check;
    return {
      ok: true,
      message:
        `Undo will delete ${plural(c.check.bills, "bill")} and the payments on them` +
        (c.check.customers ? `, and the ${plural(c.check.customers, "customer")} this import added (if nothing else of theirs exists)` : "") +
        "." +
        (c.check.laterPaid
          ? ` ${c.check.laterPaid} received later against these bills is not deleted: it stays on the customers' accounts as an advance.`
          : ""),
    };
  }, (error) => ({ ok: false, error }));
}

export async function undoBillImportAction(importId: unknown): Promise<BillUndoActionResult> {
  return safeAction(async (): Promise<BillUndoActionResult> => {
    const c = await checkFor(importId);
    if ("error" in c) return { ok: false, error: c.error! };
    if (!c.check.ok) return c.check;

    const res = await undoBillImport(c.id, c.user.username);
    if (!res.ok) return res;
    const message =
      `Deleted ${plural(res.bills, "old bill")} imported from ${res.fileName}` +
      (res.customers ? `, and ${plural(res.customers, "customer")} that import had added` : "") +
      (res.customersKept ? ` (${plural(res.customersKept, "new customer")} kept: they have other records now)` : "") +
      ".";
    await audit({ id: c.user.id, username: c.user.username }, "OLD_BILL_IMPORT_UNDO", "BillImport", c.id, `Undid import: ${message}`);
    revalidatePath("/billing");
    revalidatePath("/billing/import");
    revalidatePath("/customers");
    revalidatePath("/cash-bank");
    revalidatePath("/");
    return { ok: true, message };
  }, (error) => ({ ok: false, error }));
}
