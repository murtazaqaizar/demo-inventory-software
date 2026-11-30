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
import { requireOwnerApi } from "@/lib/guards";
import { audit } from "@/lib/audit";
import { planImport, MAX_ROWS, type ImportPlan, type Sheet } from "@/lib/product-import";
import { applyImport, loadCatalog, type ImportResult } from "@/lib/product-import-db";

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
    await requireOwnerApi();
    const sheet = parseSheet(input);
    if (!sheet) return { ok: false, error: "That file couldn't be read. Save it again as .xlsx or .csv and retry." };
    return { ok: true, plan: planImport(sheet, await loadCatalog()) };
  }, (error) => ({ ok: false, error }));
}

export async function runImport(input: unknown): Promise<RunResult> {
  return safeAction(async (): Promise<RunResult> => {
    const user = await requireOwnerApi();
    const sheet = parseSheet(input);
    if (!sheet) return { ok: false, error: "That file couldn't be read. Save it again as .xlsx or .csv and retry." };

    // Re-check against the shop as it is NOW, not as it was at preview time.
    const plan = planImport(sheet, await loadCatalog());
    if (!plan.canImport) {
      return {
        ok: false,
        error: plan.summary.errorRows
          ? "Some rows have problems (the shop may have changed since the preview). Fix them and upload again."
          : "Nothing new to import — every product in the sheet already exists.",
        plan,
      };
    }

    const result = await applyImport(plan);

    const extras = [
      result.categories && `${result.categories} new categor${result.categories === 1 ? "y" : "ies"}`,
      result.brands && `${result.brands} new brand${result.brands === 1 ? "" : "s"}`,
      result.colors && `${result.colors} new color${result.colors === 1 ? "" : "s"}`,
    ].filter(Boolean);
    await audit(
      { id: user.id, username: user.username },
      "PRODUCT_IMPORT",
      "Product",
      null,
      `Imported ${result.products} products (${result.firstCode}–${result.lastCode})` +
        (plan.summary.skippedRows ? `, skipped ${plan.summary.skippedRows} existing row(s)` : "") +
        (extras.length ? `; ${extras.join(", ")}` : "")
    );

    revalidatePath("/products");
    revalidatePath("/categories");
    revalidatePath("/");
    return { ok: true, result };
  }, (error) => ({ ok: false, error }));
}
