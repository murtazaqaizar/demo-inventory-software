"use server";

import { revalidatePath } from "next/cache";
import { requireOwnerApi } from "@/lib/guards";
import { dayEnd, dayStart } from "@/lib/dates";
import { undoAllMcpActionsInRange, undoMcpAction } from "@/lib/mcp/undo";

function revalidateAll() {
  for (const p of [
    "/ai-activity",
    "/activity",
    "/",
    "/billing",
    "/quotations",
    "/returns",
    "/purchase-orders",
    "/purchases",
    "/products",
    "/transfers",
    "/customers",
    "/suppliers",
    "/cheques",
    "/cash-bank",
    "/expenses",
    "/reports",
  ]) {
    revalidatePath(p);
  }
}

export async function undoSingleMcpAction(actionId: string): Promise<{ ok: boolean; message: string }> {
  const user = await requireOwnerApi();
  if (!actionId) return { ok: false, message: "Missing action ID." };
  const res = await undoMcpAction(actionId, { id: user.id, username: user.username });
  if (!res.ok) return { ok: false, message: res.error };
  revalidateAll();
  return { ok: true, message: res.note };
}

export async function undoDayMcpActions(
  day: string
): Promise<{ ok: boolean; message: string; undoneCount: number; failedCount: number }> {
  const user = await requireOwnerApi();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    return { ok: false, message: "Invalid day selected.", undoneCount: 0, failedCount: 0 };
  }
  const res = await undoAllMcpActionsInRange(dayStart(day), dayEnd(day), {
    id: user.id,
    username: user.username,
  });
  revalidateAll();

  if (res.undoneCount === 0 && res.failedCount === 0) {
    return { ok: true, message: "No active AI changes found for this day.", undoneCount: 0, failedCount: 0 };
  }
  const parts: string[] = [];
  if (res.undoneCount > 0) parts.push(`Undid ${res.undoneCount} AI change${res.undoneCount === 1 ? "" : "s"}.`);
  if (res.failedCount > 0) {
    parts.push(`${res.failedCount} could not be undone: ${res.errors.slice(0, 3).join("; ")}`);
  }
  return {
    ok: res.failedCount === 0 || res.undoneCount > 0,
    message: parts.join(" "),
    undoneCount: res.undoneCount,
    failedCount: res.failedCount,
  };
}
