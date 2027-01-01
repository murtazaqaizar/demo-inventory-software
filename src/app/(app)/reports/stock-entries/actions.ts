"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { safeAction } from "@/lib/action-errors";
import { requireOwnerApi } from "@/lib/guards";
import { removeStockEntries } from "@/lib/stock-entry-list";

export type ActionResult = { ok: boolean; error?: string; message?: string };

const removeSchema = z.object({
  ids: z.array(z.string().min(1)).min(1, "Tick at least one entry.").max(200, "Remove at most 200 at a time."),
  reason: z.string().trim().min(3, "Give a reason."),
});

// Owner only: it takes a stock entry out for good, so it changes stock and profit.
export async function removeEntries(formData: FormData): Promise<ActionResult> {
  return safeAction<ActionResult>(async () => {
    const user = await requireOwnerApi();
    const parsed = removeSchema.safeParse({ ids: formData.getAll("ids"), reason: formData.get("reason") ?? "" });
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const refused = await removeStockEntries(parsed.data.ids, parsed.data.reason, user);
    if (refused) return { ok: false, error: refused };
    for (const path of ["/reports", "/reports/stock-entries", "/products", "/stock-ledger", "/activity", "/"]) revalidatePath(path);
    const n = new Set(parsed.data.ids).size;
    return { ok: true, message: `${n} ${n === 1 ? "entry" : "entries"} removed. The Activity log keeps a record.` };
  }, (error) => ({ ok: false, error }));
}
