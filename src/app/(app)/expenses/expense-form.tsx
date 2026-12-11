"use client";

import { useActionState, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { addExpenseHead, createExpense, removeExpenseHead, type ActionResult } from "./actions";
import type { ExpenseHead } from "@/lib/expense-heads";
import { Button, Panel, Input, Label, Select, numInputClass } from "@/components/ui";

type Account = { id: string; name: string; kind: "CASH" | "BANK" };

export function ExpenseForm({
  heads,
  accounts,
  canAdd,
  canManageHeads,
}: {
  heads: ExpenseHead[];
  accounts: Account[];
  /** "Add expenses" / "Manage heads" ticked; the page shows this with at least one. */
  canAdd: boolean;
  canManageHeads: boolean;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  // `n` counts saves, so two saves in a row each clear the form.
  const [state, formAction, pending] = useActionState(
    async (p: ActionResult & { n: number }, fd: FormData) => ({ ...(await createExpense(fd)), n: p.n + 1 }),
    { ok: false, n: 0 }
  );

  // After a save: clear the form and say so, so it is plain the expense went in.
  useEffect(() => {
    if (state.ok) {
      formRef.current?.reset();
      router.refresh();
    }
  }, [state, router]);

  // The head list is managed inline rather than on a separate screen: you notice
  // a head is missing at the moment you are trying to file an expense under it.
  const [managing, setManaging] = useState(!canAdd);
  const [headError, setHeadError] = useState<string | null>(null);
  const [headPending, startHeadTransition] = useTransition();

  function runHead(fn: () => Promise<ActionResult>, form?: HTMLFormElement) {
    setHeadError(null);
    startHeadTransition(async () => {
      const res = await fn();
      if (res.ok) {
        form?.reset();
        router.refresh();
      } else {
        setHeadError(res.error ?? "That did not save.");
      }
    });
  }

  const custom = heads.filter((h) => !h.builtIn);

  return (
    <Panel pad>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold text-ink">{canAdd ? "Record expense" : "Expense heads"}</h2>
        {canAdd && canManageHeads && (
        <Button
          type="button"
          variant="quiet"
          className="px-2 py-1 text-[13px]"
          onClick={() => setManaging((v) => !v)}
        >
          {managing ? "Done" : "Manage heads"}
        </Button>
        )}
      </div>

      {canAdd && (
      <form ref={formRef} action={formAction} className="grid grid-cols-1 gap-3 sm:grid-cols-5 sm:items-end">
        <div>
          <Label htmlFor="e-cat">Head</Label>
          <Select id="e-cat" name="category" defaultValue="Electricity">
            {heads.map((h) => (
              <option key={h.name} value={h.name}>
                {h.name}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="e-amt">Amount (Rs)</Label>
          <Input
            id="e-amt"
            name="amountRs"
            type="number"
            step="0.01"
            min={0}
            required
            className={numInputClass}
          />
        </div>
        <div>
          <Label htmlFor="e-acct">Paid from</Label>
          <Select id="e-acct" name="accountId" defaultValue={accounts.find((a) => a.kind === "CASH")?.id}>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="e-date">Date</Label>
          <Input id="e-date" name="date" type="date" className="font-mono" />
        </div>
        <div>
          <Button type="submit" disabled={pending}>
            {pending ? "…" : "Add expense"}
          </Button>
        </div>
        <div className="sm:col-span-5">
          <Input name="note" placeholder="Note (optional) — what it was for" />
        </div>
      </form>
      )}
      {state.error && <p className="mt-2 text-sm text-bad">{state.error}</p>}
      {state.ok && !pending && (
        <p className="mt-2 text-sm text-ok" role="status">
          Expense saved and taken out of the account.
        </p>
      )}

      {canManageHeads && managing && (
        <div className="mt-5 border-t border-line pt-4">
          <h3 className="text-[15px] font-medium text-ink">Your own heads</h3>
          <p className="mb-3 text-[13px] text-ink-muted">
            The seven built-in heads are always available. Anything you add here joins the list
            on the expense form. Removing a head you have already used keeps the old expenses and just takes it
            off the form.
          </p>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              runHead(() => addExpenseHead(new FormData(e.currentTarget)), e.currentTarget);
            }}
            className="flex flex-wrap items-end gap-2"
          >
            <div>
              <Label htmlFor="head-name">New head</Label>
              <Input
                id="head-name"
                name="name"
                maxLength={40}
                required
                placeholder="Chai / packing / mobile load"
              />
            </div>
            <Button type="submit" variant="secondary" disabled={headPending}>
              {headPending ? "…" : "Add head"}
            </Button>
          </form>
          {headError && <p className="mt-2 text-[13px] text-bad">{headError}</p>}

          {custom.length > 0 ? (
            <ul className="mt-4 flex flex-wrap gap-2">
              {custom.map((h) => (
                <li
                  key={h.id}
                  className="flex items-center gap-2 rounded-control border border-line bg-surface-alt px-2.5 py-1.5 text-[15px]"
                >
                  <span className="text-ink">{h.name}</span>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      runHead(() => removeExpenseHead(new FormData(e.currentTarget)));
                    }}
                  >
                    <input type="hidden" name="id" value={h.id} />
                    <button
                      type="submit"
                      disabled={headPending}
                      aria-label={`Remove ${h.name}`}
                      className="text-ink-muted transition-colors hover:text-bad"
                    >
                      ✕
                    </button>
                  </form>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-4 text-[13px] text-ink-muted">
              You have not added any heads of your own yet.
            </p>
          )}
        </div>
      )}
    </Panel>
  );
}
