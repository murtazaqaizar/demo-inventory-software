"use client";

import { useActionState, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { voidPurchase, type ActionResult } from "./actions";
import { Input } from "@/components/ui";

// Void with a reason (accounting P1: nothing is deleted — the purchase stays on
// record as VOIDED and reversing entries cancel its stock and supplier charge).
export function VoidPurchase({
  purchaseId,
  number,
  compact = false,
  noStock = false,
}: {
  purchaseId: string;
  number: number;
  compact?: boolean;
  noStock?: boolean; // bought for an outside sale: there is no stock to reverse
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [state, formAction, pending] = useActionState(
    async (_p: ActionResult, fd: FormData) => voidPurchase(fd),
    { ok: false }
  );

  useEffect(() => {
    if (state.ok) router.refresh();
  }, [state.ok, router]);

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={compact ? "text-bad underline hover:text-bad" : "text-sm font-medium text-bad transition-colors duration-150 hover:underline"}
      >
        Void purchase
      </button>
    );
  }

  return (
    <form action={formAction} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="purchaseId" value={purchaseId} />
      <Input name="reason" placeholder={`Reason for voiding #${number}`} className="w-56" required />
      <button
        type="submit"
        disabled={pending}
        className="inline-flex h-[34px] items-center rounded-control bg-bad px-3.5 text-sm font-semibold text-white transition-[filter] duration-150 hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-45"
      >
        {pending ? "Voiding…" : noStock ? "Void and reverse it" : "Void and reverse the stock"}
      </button>
      <button type="button" onClick={() => setOpen(false)} className="text-sm font-medium text-ink-muted transition-colors duration-150 hover:text-ink">
        Cancel
      </button>
      {state.error && <p className="w-full text-[13px] text-bad">{state.error}</p>}
    </form>
  );
}
