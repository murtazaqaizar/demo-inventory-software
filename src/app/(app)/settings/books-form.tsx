"use client";

import { useActionState } from "react";
import { closeBooks, type ActionResult } from "./actions";
import { Button, Input, Label, Panel } from "@/components/ui";

// Owner sets the last closed day. See closeBooks for the rules.
export function BooksForm({ closedThrough }: { closedThrough: string }) {
  const [state, action, pending] = useActionState(
    async (_p: ActionResult, fd: FormData) => closeBooks(fd),
    { ok: false }
  );
  return (
    <Panel className="mt-6 max-w-2xl p-6">
      <h2 className="text-sm font-semibold text-ink">Close the books</h2>
      <p className="mt-1 mb-3 text-sm text-ink-muted">
        Once a month is counted and checked, close it. Nothing can then be added, edited, voided or back-dated
        on or before that day — corrections are recorded with today&apos;s date instead (a return, a re-issued bill,
        a reversed payment). Leave blank to keep every period open.
      </p>
      <form action={action} className="flex flex-wrap items-end gap-2.5">
        <div>
          <Label htmlFor="closedThrough">Closed through (last closed day)</Label>
          <Input id="closedThrough" name="closedThrough" type="date" defaultValue={closedThrough} className="w-auto font-mono" />
        </div>
        <Button type="submit" disabled={pending}>
          {pending ? "Saving…" : "Save"}
        </Button>
      </form>
      {state.error && <p className="mt-2 text-[13px] text-bad">{state.error}</p>}
      {state.ok && state.message && <p className="mt-2 text-[13px] text-ok">{state.message}</p>}
    </Panel>
  );
}
