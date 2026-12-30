"use client";

import { useState } from "react";
import { Button, Input, Label } from "@/components/ui";
import { ProductPicker, type PickerProduct } from "@/components/product-picker";
import {
  acceptDifference,
  addCustomerFromOrder,
  checkDay,
  closeOrder,
  copyStockNow,
  linkBill,
  refreshOrders,
  removeMatch,
  reopenOrder,
  saveMatches,
  saveTallyNote,
  undoAccept,
  unlinkBill,
  type Result,
} from "./actions";

/**
 * Waits until the page shows what was just saved, and reloads it if it doesn't.
 *
 * Every action revalidates these pages, which should redraw them. In Next 16.2.10 the
 * browser gets the new page but often never draws it: the save has worked and the old
 * content stays. Forms elsewhere in the software that use router.refresh() do the same.
 * If a later Next fixes it, the reload simply stops happening.
 */
async function showSaved(before: string | undefined) {
  const at = () => document.getElementById("drawn-at")?.dataset.at;
  for (let i = 0; i < 24 && at() === before; i++) await new Promise((r) => setTimeout(r, 50));
  if (before && at() === before) window.location.reload();
}

/** Runs an action, says what it answered, and makes sure the page shows the result. */
export function useAction() {
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const run = async (fn: () => Promise<Result>, after?: (r: Result) => void) => {
    setPending(true);
    const before = document.getElementById("drawn-at")?.dataset.at;
    let r: Result;
    try {
      r = await fn();
    } catch {
      r = { ok: false, error: "No answer from the software. Refresh the page to see whether it was saved." };
    }
    setResult(r);
    after?.(r);
    if (r.ok) await showSaved(before);
    setPending(false);
  };
  const said = result?.error ? (
    <p role="alert" className="text-[13px] text-bad">
      {result.error}
    </p>
  ) : result?.message ? (
    <p role="status" className="text-[13px] text-ok">
      {result.message}
    </p>
  ) : null;
  return { pending, run, said, result };
}

export function RefreshButton({ products = false, label = "Refresh" }: { products?: boolean; label?: string }) {
  const { pending, run, said } = useAction();
  return (
    <span className="inline-flex flex-wrap items-center gap-2.5">
      <Button type="button" variant="secondary" size="sm" disabled={pending} onClick={() => run(() => refreshOrders(products))}>
        {pending ? "Reading…" : label}
      </Button>
      {said}
    </span>
  );
}

export function LinkBillButton({ orderRef, number }: { orderRef: string; number: number }) {
  const { pending, run, said } = useAction();
  const link = (confirmed: boolean) =>
    run(
      () => linkBill(orderRef, number, confirmed),
      (r) => {
        if (r.confirm && window.confirm(r.confirm)) link(true);
      }
    );
  return (
    <span className="inline-flex flex-col items-end gap-1">
      <Button type="button" variant="secondary" size="sm" disabled={pending} onClick={() => link(false)}>
        {pending ? "Linking…" : `Link #${number}`}
      </Button>
      {said}
    </span>
  );
}

export function LinkByNumber({ orderRef }: { orderRef: string }) {
  const { pending, run, said } = useAction();
  const [number, setNumber] = useState("");
  const link = (confirmed: boolean) =>
    run(
      () => linkBill(orderRef, Number(number), confirmed),
      (r) => {
        if (r.ok) setNumber("");
        else if (r.confirm && window.confirm(r.confirm)) link(true);
      }
    );
  return (
    <form
      className="flex flex-wrap items-end gap-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        link(false);
      }}
    >
      <div>
        <Label htmlFor="bill-number">Link a bill by its number</Label>
        <Input id="bill-number" type="number" inputMode="numeric" min={1} step={1} required value={number} onChange={(e) => setNumber(e.target.value)} className="max-w-[160px] font-mono" />
      </div>
      <Button type="submit" variant="secondary" disabled={pending}>
        {pending ? "Linking…" : "Link bill"}
      </Button>
      {said}
    </form>
  );
}

export function UnlinkButton({ orderRef, invoiceId, number }: { orderRef: string; invoiceId: string; number: number }) {
  const { pending, run, said } = useAction();
  return (
    <span className="inline-flex flex-col items-end gap-1">
      <Button
        type="button"
        variant="quiet"
        size="sm"
        disabled={pending}
        aria-label={`Unlink bill #${number}`}
        onClick={() => {
          if (window.confirm(`Unlink bill #${number} from ${orderRef}? The bill itself does not change.`)) run(() => unlinkBill(orderRef, invoiceId));
        }}
      >
        Unlink
      </Button>
      {said}
    </span>
  );
}

function ReasonForm({ label, button, placeholder, action }: { label: string; button: string; placeholder: string; action: (reason: string) => Promise<Result> }) {
  const { pending, run, said } = useAction();
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(true)}>
        {button}
      </Button>
    );
  }
  return (
    <form
      className="flex w-full flex-wrap items-end gap-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        const reason = String(new FormData(e.currentTarget).get("reason") ?? "");
        run(() => action(reason), (r) => r.ok && setOpen(false));
      }}
    >
      <div className="min-w-[240px] flex-1">
        <label className="block text-[13px] font-medium text-ink-muted">
          {label}
          <Input name="reason" required minLength={3} maxLength={300} placeholder={placeholder} autoFocus className="mt-1.5" />
        </label>
      </div>
      <Button type="submit" disabled={pending}>
        {pending ? "Saving…" : button}
      </Button>
      <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
        Back
      </Button>
      {said}
    </form>
  );
}

export function CloseOrder({ orderRef }: { orderRef: string }) {
  return <ReasonForm label="Why does it need no bill?" button="Mark as not needed" placeholder="For example: test order" action={(reason) => closeOrder(orderRef, reason)} />;
}

export function AcceptDifference({ orderRef, mark }: { orderRef: string; mark: string }) {
  return <ReasonForm label="Why is this difference fine?" button="Accept this difference" placeholder="For example: agreed on the phone" action={(reason) => acceptDifference(orderRef, mark, reason)} />;
}

export function SimpleButton({ kind, orderRef }: { kind: "reopen" | "undoAccept" | "addCustomer"; orderRef: string }) {
  const { pending, run, said } = useAction();
  const { label, action } = {
    reopen: { label: "Put back on the tally", action: reopenOrder },
    undoAccept: { label: "Stop accepting", action: undoAccept },
    addCustomer: { label: "Add as a customer", action: addCustomerFromOrder },
  }[kind];
  return (
    <span className="inline-flex flex-wrap items-center gap-2.5">
      <Button type="button" variant="secondary" size="sm" disabled={pending} onClick={() => run(() => action(orderRef))}>
        {pending ? "Saving…" : label}
      </Button>
      {said}
    </span>
  );
}

export function TallyNote({ orderRef, initial }: { orderRef: string; initial: string }) {
  const { pending, run, said } = useAction();
  const [value, setValue] = useState(initial);
  return (
    <form
      className="flex flex-col items-start gap-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        run(() => saveTallyNote(orderRef, value));
      }}
    >
      <label htmlFor="tally-note" className="text-[13px] font-medium text-ink-muted">
        Only seen in this software
      </label>
      <textarea
        id="tally-note"
        rows={3}
        maxLength={1000}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="w-full rounded-control border border-line-strong bg-surface px-3.5 py-2.5 text-[15px] text-ink outline-none focus:border-accent focus:shadow-[0_0_0_3px_var(--color-accent-soft)]"
      />
      <Button type="submit" variant="secondary" size="sm" disabled={pending || value === initial}>
        {pending ? "Saving…" : "Save note"}
      </Button>
      {said}
    </form>
  );
}

/** Marks a day of orders as looked through, or takes the mark off. */
export function DayCheckButton({ day, mark, checked }: { day: string; mark: string; checked: boolean }) {
  const { pending, run, said } = useAction();
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button type="button" variant={checked ? "quiet" : "secondary"} size="sm" disabled={pending} aria-label={`${checked ? "Take off the check mark for" : "Mark as checked"} ${day}`} onClick={() => run(() => checkDay(day, mark, !checked))}>
        {pending ? "Saving…" : checked ? "Undo" : "Mark as checked"}
      </Button>
      {said}
    </span>
  );
}

export function CopyStockButton({ count }: { count: number }) {
  const { pending, run, said } = useAction();
  return (
    <span className="inline-flex flex-wrap items-center gap-2.5">
      <Button
        type="button"
        size="sm"
        disabled={pending}
        onClick={() => {
          if (window.confirm(`Set about ${count} stock count${count === 1 ? "" : "s"} on the website to what this software has?`)) run(copyStockNow);
        }}
      >
        {pending ? "Copying…" : "Copy stock to the website"}
      </Button>
      {said}
    </span>
  );
}

// --- Matching products ------------------------------------------------------

export type MatchRow = { code: string; title: string; name: string; suggestion: { productId: string; label: string; sure: boolean; why: string } | null };

/** One page of website products with no match yet. Sure guesses start ticked. */
export function MatchTable({ rows, products, allSure }: { rows: MatchRow[]; products: PickerProduct[]; allSure: { code: string; productId: string }[] }) {
  const { pending, run, said } = useAction();
  const [ticked, setTicked] = useState(() => new Set(rows.filter((r) => r.suggestion?.sure).map((r) => r.code)));
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [choosing, setChoosing] = useState<string | null>(null);
  const choice = (r: MatchRow) => picked[r.code] ?? r.suggestion?.productId ?? "";
  const chosen = rows.filter((r) => ticked.has(r.code) && choice(r)).map((r) => ({ code: r.code, productId: choice(r) }));
  const tick = (code: string, on: boolean) =>
    setTicked((t) => {
      const next = new Set(t);
      if (on) next.add(code);
      else next.delete(code);
      return next;
    });
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2.5 border-b border-line px-4 py-4 md:px-6">
        <Button type="button" disabled={pending || !chosen.length} onClick={() => run(() => saveMatches(chosen))}>
          {pending ? "Saving…" : `Match ${chosen.length} ticked`}
        </Button>
        {allSure.length > chosen.length && (
          <Button
            type="button"
            variant="secondary"
            disabled={pending}
            onClick={() => {
              if (window.confirm(`Match all ${allSure.length} products where the brand and model are the same?`)) run(() => saveMatches(allSure));
            }}
          >
            Match all {allSure.length} sure ones
          </Button>
        )}
        {said}
      </div>
      <ul>
        {rows.map((r) => {
          const own = picked[r.code] ? products.find((p) => p.id === picked[r.code]) : null;
          return (
            <li key={r.code} className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 border-b border-line px-4 py-3 last:border-0 md:grid-cols-[auto_1fr_1.3fr] md:items-center md:px-6">
              <input
                type="checkbox"
                aria-label={`Match ${r.title}`}
                checked={ticked.has(r.code) && !!choice(r)}
                disabled={!choice(r)}
                onChange={(e) => tick(r.code, e.target.checked)}
                className="mt-1 h-4 w-4 accent-[var(--color-accent)] md:mt-0"
              />
              <div className="min-w-0">
                <div className="font-medium">{r.title}</div>
                <div className="text-[13px] text-ink-muted">
                  <span className="font-mono">{r.code}</span> · {r.name}
                </div>
              </div>
              <div className="col-start-2 min-w-0 md:col-start-3">
                {choosing === r.code ? (
                  <ProductPicker
                    products={products}
                    value={picked[r.code] ?? ""}
                    onChange={(id) => {
                      if (!id) return;
                      setPicked((p) => ({ ...p, [r.code]: id }));
                      tick(r.code, true);
                      setChoosing(null);
                    }}
                  />
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      {own ? (
                        <>
                          <div>{[own.name, own.brand?.name, own.model].filter(Boolean).join(" ")}</div>
                          <div className="text-[13px] text-ink-muted">Your choice</div>
                        </>
                      ) : r.suggestion ? (
                        <>
                          <div>{r.suggestion.label}</div>
                          <div className={`text-[13px] ${r.suggestion.sure ? "text-ok" : "text-warn"}`}>{r.suggestion.why}</div>
                        </>
                      ) : (
                        <span className="text-ink-muted">No likely product</span>
                      )}
                    </div>
                    <Button type="button" variant="quiet" size="sm" onClick={() => setChoosing(r.code)}>
                      {choice(r) ? "Change" : "Choose"}
                    </Button>
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function RemoveMatch({ code }: { code: string }) {
  const { pending, run, said } = useAction();
  return (
    <span className="inline-flex flex-col items-end gap-1">
      <Button type="button" variant="quiet" size="sm" disabled={pending} aria-label={`Remove the match for ${code}`} onClick={() => run(() => removeMatch(code))}>
        Remove
      </Button>
      {said}
    </span>
  );
}
