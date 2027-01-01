"use client";

import { useState, useTransition } from "react";
import { removeEntries, type ActionResult } from "./actions";
import { Input, rowClass, tableClass, tdClass, tdNumClass, thClass, thNumClass } from "@/components/ui";
import { formatPKR } from "@/lib/money";

export type EntryRow = {
  id: string;
  when: string;
  label: string;
  item: string;
  location: string;
  qty: string;
  qtyMilli: number;
  stockKey: string;
  cost: string;
  valuePaisa: number;
  reason: string;
  enteredBy: string;
  removable: boolean;
};

const signed = (paisa: number) => `${paisa < 0 ? "− " : "+ "}${formatPKR(Math.abs(paisa))}`;

export function EntriesTable({ rows, canRemove }: { rows: EntryRow[]; canRemove: boolean }) {
  const [ticked, setTicked] = useState<string[]>([]);
  const [reason, setReason] = useState("");
  const [state, setState] = useState<ActionResult>({ ok: false });
  const [pending, startTransition] = useTransition();

  // Entries just removed are gone from `rows`, so they stop counting here too.
  const chosen = rows.filter((r) => ticked.includes(r.id));
  const profit = chosen.reduce((s, r) => s - r.valuePaisa, 0);
  const perStock = new Map<string, number>();
  for (const r of chosen) perStock.set(r.stockKey, (perStock.get(r.stockKey) ?? 0) + r.qtyMilli);
  const cancels = [...perStock.values()].every((q) => q === 0);

  // Not a form `action`: React clears the form after one, which would untick the
  // boxes on screen after a refusal while the entries still counted as ticked.
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const fd = new FormData();
    for (const r of chosen) fd.append("ids", r.id);
    fd.set("reason", reason);
    startTransition(async () => {
      const result = await removeEntries(fd);
      setState(result);
      if (result.ok) {
        setTicked([]);
        setReason("");
      }
    });
  };

  return (
    <form onSubmit={submit}>
      <div className="tablewrap">
        <table className={tableClass}>
          <thead>
            <tr>
              {canRemove && <th className={thClass}>Tick</th>}
              <th className={thClass}>When</th>
              <th className={thClass}>Entered as</th>
              <th className={thClass}>Item</th>
              <th className={thClass}>Entered by</th>
              <th className={thNumClass}>Quantity</th>
              <th className={thNumClass}>Cost each</th>
              <th className={thNumClass}>Amount</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className={rowClass}>
                {canRemove && (
                  <td className={tdClass} data-label="Tick">
                    {r.removable ? (
                      <input
                        type="checkbox"
                        disabled={pending}
                        checked={ticked.includes(r.id)}
                        onChange={(e) => setTicked((t) => (e.target.checked ? [...t, r.id] : t.filter((x) => x !== r.id)))}
                        aria-label={`${r.label}, ${r.item}, ${r.qty}`}
                        className="h-4 w-4 accent-[var(--color-accent)]"
                      />
                    ) : (
                      "—"
                    )}
                  </td>
                )}
                <td className={`${tdClass} whitespace-nowrap`} data-label="When">{r.when}</td>
                <td className={tdClass} data-label="Entered as">
                  {r.label}
                  {r.reason && r.reason !== r.label && <span className="block text-[13px] text-ink-muted">{r.reason}</span>}
                </td>
                <td className={tdClass} data-label="Item">
                  {r.item}
                  <span className="block text-[13px] text-ink-muted">{r.location}</span>
                </td>
                <td className={tdClass} data-label="Entered by">{r.enteredBy}</td>
                <td className={`${tdNumClass} whitespace-nowrap`} data-label="Quantity">{r.qty}</td>
                <td className={`${tdNumClass} whitespace-nowrap`} data-label="Cost each">{r.cost}</td>
                <td className={`${tdNumClass} whitespace-nowrap`} data-label="Amount">{signed(r.valuePaisa)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {canRemove && (
        <div className="no-print border-t border-line px-4 py-4 text-[15px] md:px-6">
          {chosen.length === 0 ? (
            <p className="text-ink-muted">
              If an entry was a mistake and another entry undid it, tick both to remove them. Only entries that cancel each other out have a tick box.
            </p>
          ) : (
            <>
              <p className="text-ink">
                {cancels ? (
                  <>
                    {chosen.length} ticked. Stock: <strong>no change</strong>. Net profit:{" "}
                    <strong>{profit === 0 ? "no change" : signed(profit)}</strong>.
                  </>
                ) : (
                  "Now tick the entry that cancels it out (same item, same place, opposite quantity)."
                )}
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Input
                  aria-label="Reason for removing"
                  placeholder="Reason for removing"
                  className="w-64"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  required
                  minLength={3}
                />
                <button
                  type="submit"
                  disabled={pending || !cancels}
                  className="inline-flex h-[34px] items-center rounded-control bg-bad px-3 text-[13px] font-semibold text-white transition-[filter] duration-150 hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {pending ? "Removing…" : "Remove for good"}
                </button>
                <button type="button" onClick={() => setTicked([])} className="text-[13px] font-medium text-ink-muted hover:text-ink">
                  Cancel
                </button>
              </div>
            </>
          )}
          {state.error && <p role="alert" className="mt-2 text-bad">{state.error}</p>}
          {state.ok && <p role="status" className="mt-2 text-ok">{state.message}</p>}
        </div>
      )}
    </form>
  );
}
