"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { addMoneyAccount, editMoneyAccount, setMoneyAccountActive, type ActionResult } from "./actions";
import { Badge, Button, Input, Label, Panel, Select, numInputClass } from "@/components/ui";
import { formatPKR } from "@/lib/money";

type Account = {
  id: string;
  name: string;
  kind: "CASH" | "BANK";
  detail: string | null;
  active: boolean;
  isMain: boolean;
  balancePaisa: number;
};

// The shop's own list of accounts (client request 2026-12-18): add UBL 1, UBL 2,
// Bank Al Habib, JazzCash, Easypaisa..., rename them, hide ones not used any more.
// Every payment form then asks which of these the money went into or came out of.
export function AccountsPanel({ accounts, canEdit }: { accounts: Account[]; canEdit: boolean }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);

  function run(fn: () => Promise<ActionResult>, after?: () => void) {
    setError(null);
    startTransition(async () => {
      const res = await fn();
      if (res.ok) {
        after?.();
        router.refresh();
      } else setError(res.error ?? "That did not save.");
    });
  }

  const hiddenCount = accounts.filter((a) => !a.active).length;
  const shown = accounts.filter((a) => a.active || showHidden);

  return (
    <Panel pad>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-semibold text-ink">Accounts</h2>
          <p className="text-[13px] text-ink-muted">
            Add each bank account and wallet you take money in (UBL 1, Bank Al Habib, JazzCash, Easypaisa…). Bills,
            payments, cheques and expenses then ask which one.
          </p>
        </div>
        {canEdit && !adding && (
          <Button type="button" variant="secondary" size="sm" onClick={() => setAdding(true)}>
            Add account
          </Button>
        )}
      </div>

      {adding && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const fd = new FormData(e.currentTarget);
            run(() => addMoneyAccount(fd), () => setAdding(false));
          }}
          className="mb-4 grid grid-cols-1 gap-3 rounded-control border border-line bg-surface-alt p-3 sm:grid-cols-5 sm:items-end"
        >
          <div className="sm:col-span-2">
            <Label htmlFor="acc-name">Name</Label>
            <Input id="acc-name" name="name" required maxLength={40} placeholder="e.g. UBL 1, JazzCash" autoFocus />
          </div>
          <div>
            <Label htmlFor="acc-kind">Type</Label>
            <Select id="acc-kind" name="kind" defaultValue="BANK">
              <option value="BANK">Bank / wallet</option>
              <option value="CASH">Cash</option>
            </Select>
          </div>
          <div className="sm:col-span-2">
            <Label htmlFor="acc-detail">Account no. / note (optional)</Label>
            <Input id="acc-detail" name="detail" maxLength={80} placeholder="e.g. 0123-4567890 or 0300-1234567" />
          </div>
          <div>
            <Label htmlFor="acc-open">Money in it now (Rs)</Label>
            <Input id="acc-open" name="openingRs" type="number" step="0.01" placeholder="0" className={numInputClass} />
          </div>
          <div className="flex gap-2 sm:col-span-4">
            <Button type="submit" disabled={pending}>
              {pending ? "…" : "Save account"}
            </Button>
            <Button type="button" variant="quiet" onClick={() => setAdding(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {error && <p className="mb-3 text-[13px] text-bad">{error}</p>}

      <ul className="divide-y divide-line">
        {shown.map((a) =>
          editing === a.id ? (
            <li key={a.id} className="py-2.5">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const fd = new FormData(e.currentTarget);
                  run(() => editMoneyAccount(fd), () => setEditing(null));
                }}
                className="flex flex-wrap items-end gap-2"
              >
                <input type="hidden" name="accountId" value={a.id} />
                <div>
                  <Label htmlFor={`en-${a.id}`}>Name</Label>
                  <Input id={`en-${a.id}`} name="name" defaultValue={a.name} required maxLength={40} />
                </div>
                <div className="min-w-[220px] flex-1">
                  <Label htmlFor={`ed-${a.id}`}>Account no. / note</Label>
                  <Input id={`ed-${a.id}`} name="detail" defaultValue={a.detail ?? ""} maxLength={80} />
                </div>
                <Button type="submit" size="sm" disabled={pending}>
                  {pending ? "…" : "Save"}
                </Button>
                <Button type="button" size="sm" variant="quiet" onClick={() => setEditing(null)}>
                  Cancel
                </Button>
              </form>
            </li>
          ) : (
            <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
              <div className="min-w-0 flex-1">
                <span className={`font-medium ${a.active ? "text-ink" : "text-ink-muted line-through"}`}>{a.name}</span>{" "}
                <span className="text-[13px] text-ink-muted">
                  {a.kind === "CASH" ? "Cash" : "Bank / wallet"}
                  {a.detail ? ` · ${a.detail}` : ""}
                </span>
                {a.isMain && (
                  <span className="ml-2">
                    <Badge>Main {a.kind === "CASH" ? "cash" : "bank"}</Badge>
                  </span>
                )}
                {!a.active && (
                  <span className="ml-2">
                    <Badge tone="amber">Hidden</Badge>
                  </span>
                )}
              </div>
              <span className={`font-mono ${a.balancePaisa < 0 ? "text-bad" : "text-ink"}`}>{formatPKR(a.balancePaisa)}</span>
              {canEdit && (
                <span className="flex gap-1">
                  <Button type="button" size="sm" variant="quiet" onClick={() => setEditing(a.id)}>
                    Rename
                  </Button>
                  {!a.isMain && (
                    <Button
                      type="button"
                      size="sm"
                      variant="quiet"
                      disabled={pending}
                      onClick={() => {
                        const fd = new FormData();
                        fd.set("accountId", a.id);
                        fd.set("active", String(!a.active));
                        run(() => setMoneyAccountActive(fd));
                      }}
                    >
                      {a.active ? "Hide" : "Bring back"}
                    </Button>
                  )}
                </span>
              )}
            </li>
          )
        )}
      </ul>
      {hiddenCount > 0 && (
        <button
          type="button"
          className="mt-2 text-[13px] text-accent hover:underline"
          onClick={() => setShowHidden((v) => !v)}
        >
          {showHidden ? "Hide the hidden accounts" : `Show ${hiddenCount} hidden account${hiddenCount === 1 ? "" : "s"}`}
        </button>
      )}
    </Panel>
  );
}
