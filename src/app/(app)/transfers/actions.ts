"use server";

// Saving a stock transfer. The rules and the write are in src/lib/transfers.ts;
// this adds the login check (staff may move stock — it shows no costs), the
// activity log and the refresh.

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { safeAction } from "@/lib/action-errors";
import { requirePermApi } from "@/lib/guards";
import { audit } from "@/lib/audit";
import { createTransfer } from "@/lib/transfers";

const schema = z.object({
  fromLocationId: z.string().min(1),
  toLocationId: z.string().min(1),
  note: z.string().max(200).optional(),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        colorId: z.string().optional(),
        qty: z.union([z.number(), z.string().max(20)]),
      })
    )
    .min(1, "Add at least one product.")
    .max(500),
});

export type TransferActionResult = { ok: true; id: string } | { ok: false; error: string };

export async function saveTransfer(input: unknown): Promise<TransferActionResult> {
  return safeAction(async (): Promise<TransferActionResult> => {
    const user = await requirePermApi("transfers");
    const parsed = schema.safeParse(input);
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };

    const res = await createTransfer(parsed.data, user.username);
    if (!res.ok) return res;

    await audit(
      { id: user.id, username: user.username },
      "STOCK_TRANSFER",
      "StockTransfer",
      res.id,
      `Transfer #${res.number}: ${res.fromName} → ${res.toName}, ${res.lines} line${res.lines === 1 ? "" : "s"}`
    );
    revalidatePath("/transfers");
    revalidatePath("/products");
    revalidatePath("/");
    return { ok: true, id: res.id };
  }, (error) => ({ ok: false, error }));
}
