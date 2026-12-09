"use client";

import { useActionState, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { voidExpense, type ActionResult } from "./actions";
import { Input } from "@/components/ui";

// Void with a reason (accounting rule: nothing is deleted — the expense stays on
// the list as voided and a reversing entry puts the money back).
export function VoidExpense({ expenseId }: { expenseId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [state, formAction, pending] = useActionState(
    async (_p: ActionResult, fd: FormData) => voidExpense(fd),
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
        className="text-[13px] font-medium text-bad transition-colors duration-150 hover:underline"
      >
        Void
      </button>
    );
  }

  return (
    <form action={formAction} className="flex flex-wrap items-center justify-end gap-2">
      <input type="hidden" name="expenseId" value={expenseId} />
      <Input name="reason" placeholder="Reason for voiding" className="w-48" required autoFocus />
      <button
        type="submit"
        disabled={pending}
        className="inline-flex h-[34px] items-center rounded-control bg-bad px-3 text-[13px] font-semibold text-white transition-[filter] duration-150 hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-45"
      >
        {pending ? "Voiding…" : "Void and return the money"}
      </button>
      <button
        type="button"
        onClick={() => setOpen(false)}
        className="text-[13px] font-medium text-ink-muted transition-colors duration-150 hover:text-ink"
      >
        Cancel
      </button>
      {state.error && <p className="w-full text-right text-[13px] text-bad">{state.error}</p>}
    </form>
  );
}
