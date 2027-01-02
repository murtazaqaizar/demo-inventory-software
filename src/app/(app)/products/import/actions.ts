"use server";

// Bulk product import — the two server actions behind /products/import.
//
//   previewImport: run the rules, save nothing. The page shows the result.
//   runImport:     run the rules AGAIN on a fresh snapshot, then write — all or
//                  nothing. It never trusts the preview the browser saw: the shop
//                  may have changed since, and the browser could send anything.
//
// Owner only, checked here and not just by hiding the page: a server action can be
// called directly without going through the UI (Next.js data-security guide).
// The sheet is read into rows in the BROWSER (step 6), so only text arrives here.

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { safeAction } from "@/lib/action-errors";
import { requirePermApi } from "@/lib/guards";
import { audit } from "@/lib/audit";
import { planImport, MAX_ROWS, type ImportPlan, type Sheet } from "@/lib/product-import";
import { applyImport, checkUndo, ImportChanged, loadCatalog, undoImport, type ImportResult, type UndoBlocker } from "@/lib/product-import-db";

// Shape check on what the browser sends. Generous caps (blank rows still count
// toward the length) — planImport gives the friendly "too many rows" message.
const sheetSchema = z.object({
  headers: z.array(z.string().max(200)).max(60),
  rows: z
    .array(
      z.object({
        line: z.number().int().positive(),
        cells: z.array(z.string().max(1000)).max(60),
      })
    )
    .max(MAX_ROWS * 4),
});

export type PreviewResult = { ok: true; plan: ImportPlan } | { ok: false; error: string };
export type RunResult =
  | { ok: true; result: ImportResult }
  | { ok: false; error: string; plan?: ImportPlan }; // plan: when the rules now refuse it

function parseSheet(input: unknown): Sheet | null {
  const parsed = sheetSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

export async function previewImport(input: unknown): Promise<PreviewResult> {
  return safeAction(async (): Promise<PreviewResult> => {
    await requirePermApi("productImport");
    const sheet = parseSheet(input);
    if (!sheet) return { ok: false, error: "That file couldn't be read. Save it again as .xlsx or .csv and retry." };
    return { ok: true, plan: planImport(sheet, await loadCatalog()) };
  }, (error) => ({ ok: false, error }));
}

export async function runImport(input: unknown, fileName: unknown): Promise<RunResult> {
  return safeAction(async (): Promise<RunResult> => {
    const user = await requirePermApi("productImport");
    const sheet = parseSheet(input);
    if (!sheet) return { ok: false, error: "That file couldn't be read. Save it again as .xlsx or .csv and retry." };
    const name = typeof fileName === "string" && fileName.trim() ? fileName.trim().slice(0, 200) : "(unnamed file)";

    // Re-check against the shop as it is NOW, not as it was at preview time.
    const refused = (plan: ImportPlan): RunResult => ({
      ok: false,
      error: plan.summary.errorRows
        ? "Some rows have problems (the shop may have changed since the preview). Fix them and upload again."
        : "Nothing new to import — every product in the sheet already exists.",
      plan,
    });
    const plan = planImport(sheet, await loadCatalog());
    if (!plan.canImport) return refused(plan);

    // And once more as it is written, so the same file sent twice adds nothing twice.
    let result: ImportResult;
    try {
      result = await applyImport(plan, { fileName: name, username: user.username }, { replan: (catalog) => planImport(sheet, catalog) });
    } catch (e) {
      if (e instanceof ImportChanged) return refused(e.plan);
      throw e;
    }

    const extras = [
      result.categories && `${result.categories} new categor${result.categories === 1 ? "y" : "ies"}`,
      result.brands && `${result.brands} new brand${result.brands === 1 ? "" : "s"}`,
      result.colors && `${result.colors} new color${result.colors === 1 ? "" : "s"}`,
    ].filter(Boolean);
    await audit(
      { id: user.id, username: user.username },
      "PRODUCT_IMPORT",
      "ProductImport",
      result.importId,
      `Imported ${result.products} products from ${name} (${result.firstCode}–${result.lastCode})` +
        (plan.summary.skippedRows ? `, skipped ${plan.summary.skippedRows} existing row(s)` : "") +
        (extras.length ? `; ${extras.join(", ")}` : "")
    );

    revalidatePath("/products");
    revalidatePath("/categories");
    revalidatePath("/");
    return { ok: true, result };
  }, (error) => ({ ok: false, error }));
}

// ---------------------------------------------------------------------------
// Undo an import
// ---------------------------------------------------------------------------

export type UndoActionResult =
  | { ok: true; message: string }
  | { ok: false; error: string; blockers?: UndoBlocker[] };

const importIdSchema = z.string().min(1).max(64);

/** Can it be undone? Saves nothing — lets the page say why not before anyone clicks. */
export async function checkUndoAction(importId: unknown): Promise<UndoActionResult> {
  return safeAction(async (): Promise<UndoActionResult> => {
    await requirePermApi("productImport");
    const id = importIdSchema.safeParse(importId);
    if (!id.success) return { ok: false, error: "Unknown import." };
    const check = await checkUndo(id.data);
    return check.ok
      ? { ok: true, message: `Undo will remove ${check.products} product${check.products === 1 ? "" : "s"}.` }
      : check;
  }, (error) => ({ ok: false, error }));
}

export async function undoImportAction(importId: unknown): Promise<UndoActionResult> {
  return safeAction(async (): Promise<UndoActionResult> => {
    const user = await requirePermApi("productImport");
    const id = importIdSchema.safeParse(importId);
    if (!id.success) return { ok: false, error: "Unknown import." };

    const res = await undoImport(id.data, user.username);
    if (!res.ok) return res;

    const extras = [
      res.categories && `${res.categories} categor${res.categories === 1 ? "y" : "ies"}`,
      res.brands && `${res.brands} brand${res.brands === 1 ? "" : "s"}`,
      res.colors && `${res.colors} color${res.colors === 1 ? "" : "s"}`,
    ].filter(Boolean);
    const message =
      `Removed ${res.products} product${res.products === 1 ? "" : "s"} imported from ${res.fileName}` +
      (extras.length ? `, and ${extras.join(", ")} that import had added` : "") +
      ".";
    await audit({ id: user.id, username: user.username }, "PRODUCT_IMPORT_UNDO", "ProductImport", id.data, `Undid import: ${message}`);

    revalidatePath("/products");
    revalidatePath("/products/import");
    revalidatePath("/categories");
    revalidatePath("/");
    return { ok: true, message };
  }, (error) => ({ ok: false, error }));
}
