"use client";

// Receiving money against bills, and taking a bill back off a payment
// (client request 2026-12-08).

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Label, Select } from "@/components/ui";
import { formatPKR } from "@/lib/money";
import { recordCustomerPayment, removeBillFromPayment } from "../actions";

export type OpenBill = { id: string; number: number; date: string; owingPaisa: number };

const toRs = (paisa: number) => String(paisa / 100);
const toPaisa = (rs: string) => Math.round((Number(rs) || 0) * 100);

export function ReceivePayment({ customerId, bills }: { customerId: string; bills: OpenBill[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [typedRs, setTypedRs] = useState("");
  // Until an amount is typed, the amount is the total of the ticked bills.
  const [typed, setTyped] = useState(false);
  const [method, setMethod] = useState("CASH");
  const [note, setNote] = useState("");
  // invoiceId -> rupees put against that bill; present = ticked.
  const [picked, setPicked] = useState<Record<string, string>>({});

  const linkedPaisa = Object.values(picked).reduce((s, v) => s + toPaisa(v), 0);
  const amountRs = typed ? typedRs : linkedPaisa > 0 ? toRs(linkedPaisa) : "";
  const amountPaisa = toPaisa(amountRs);
  const advancePaisa = amountPaisa - linkedPaisa;

  function toggle(b: OpenBill, on: boolean) {
    setPicked((prev) => {
      const next = { ...prev };
      if (!on) {
        delete next[b.id];
        return next;
      }
      // Fill the bill with what it owes, or — once an amount is typed — with
      // what is left of it (the full owing again if nothing is left, so the
      // "more than received" warning shows).
      const used = Object.values(prev).reduce((s, v) => s + toPaisa(v), 0);
      const left = typed ? Math.max(0, amountPaisa - used) : b.owingPaisa;
      next[b.id] = toRs(Math.min(b.owingPaisa, left || b.owingPaisa));
      return next;
    });
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setDone(null);
    if (advancePaisa < 0) {
      setError("The bills add up to more than the amount received.");
      return;
    }
    const fd = new FormData();
    fd.set("customerId", customerId);
    fd.set("amountRs", amountRs);
    fd.set("method", method);
    if (note) fd.set("note", note);
    for (const [id, rs] of Object.entries(picked)) fd.set(`bill_${id}`, rs);
    start(async () => {
      const res = await recordCustomerPayment(fd);
      if (!res.ok) {
        setError(res.error ?? "Could not save the payment.");
        return;
      }
      setDone(`Saved ${formatPKR(amountPaisa)}.`);
      setTypedRs("");
      setTyped(false);
      setNote("");
      setPicked({});
      router.refresh();
    });
  }

  return (
    <form onSubmit={submit} className="no-print space-y-3">
      <div className="grid grid-cols-[1fr_auto] gap-2">
        <div>
          <Label htmlFor="pay-amount">Amount (Rs)</Label>
          <Input
            id="pay-amount"
            type="number"
            step="0.01"
            min={0}
            value={amountRs}
            onChange={(e) => {
              setTyped(true);
              setTypedRs(e.target.value);
            }}
            className="font-mono"
            required
          />
        </div>
        <div>
          <Label htmlFor="pay-method">By</Label>
          <Select id="pay-method" value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="CASH">Cash</option>
            <option value="ONLINE">Online</option>
            <option value="CHEQUE">Cheque</option>
          </Select>
        </div>
      </div>

      {bills.length > 0 && (
        <fieldset>
          <legend className="mb-1 text-[13px] font-medium text-ink-muted">Against bills (optional)</legend>
          <div className="max-h-56 space-y-1.5 overflow-y-auto">
            {bills.map((b) => {
              const on = b.id in picked;
              return (
                <div key={b.id} className="flex items-center gap-2 text-[14px]">
                  <label className="flex min-w-0 flex-1 items-center gap-2">
                    <input type="checkbox" checked={on} onChange={(e) => toggle(b, e.target.checked)} />
                    <span className="truncate">
                      #{b.number} <span className="text-ink-muted">· {b.date} · owes {formatPKR(b.owingPaisa)}</span>
                    </span>
                  </label>
                  {on && (
                    <Input
                      type="number"
                      step="0.01"
                      min={0}
                      aria-label={`Amount for bill ${b.number}`}
                      value={picked[b.id]}
                      onChange={(e) => setPicked((p) => ({ ...p, [b.id]: e.target.value }))}
                      className="h-8 w-24 text-right font-mono"
                    />
                  )}
                </div>
              );
            })}
          </div>
          {linkedPaisa > 0 && (
            <p className={`mt-2 text-[13px] ${advancePaisa < 0 ? "text-bad" : "text-ink-muted"}`}>
              Against bills {formatPKR(linkedPaisa)}
              {advancePaisa > 0 && ` · advance ${formatPKR(advancePaisa)}`}
              {advancePaisa < 0 && ` · ${formatPKR(-advancePaisa)} more than received`}
            </p>
          )}
        </fieldset>
      )}

      <div>
        <Label htmlFor="pay-note">Note</Label>
        <Input id="pay-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional" />
      </div>
      <Button type="submit" className="w-full" disabled={pending}>
        {pending ? "Saving…" : "Record payment"}
      </Button>
      {error && <p className="text-[13px] text-bad">{error}</p>}
      {done && <p className="text-[13px] text-ok">{done}</p>}
    </form>
  );
}

// One bill on a payment, with "Remove": asks whether the money stays as
// advance or comes off the payment, every time.
export function LinkedBillRow({
  allocationId,
  billNo,
  amountPaisa,
  canReduce,
}: {
  allocationId: string;
  billNo: number;
  amountPaisa: number;
  canReduce: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function run(mode: "ADVANCE" | "REDUCE") {
    setError(null);
    start(async () => {
      const res = await removeBillFromPayment({ allocationId, mode });
      if (!res.ok) setError(res.error ?? "Could not remove the bill.");
      else {
        setOpen(false);
        router.refresh();
      }
    });
  }

  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span>Bill #{billNo}</span>
        <span className="flex items-baseline gap-3">
          <span className="font-mono text-ink-muted">{formatPKR(amountPaisa)}</span>
          {!open && (
            <button type="button" className="text-[13px] text-ink-muted underline hover:text-bad" onClick={() => setOpen(true)}>
              Remove
            </button>
          )}
        </span>
      </div>
      {open && (
        <div className="mt-1 rounded-control border border-line bg-surface-alt p-2 text-[13px]">
          <p className="mb-2 text-ink">
            Take bill #{billNo} ({formatPKR(amountPaisa)}) off this payment. What happens to the money?
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" className="px-2.5 py-1 text-[13px]" disabled={pending} onClick={() => run("ADVANCE")}>
              {pending ? "Saving…" : "Keep as advance"}
            </Button>
            {canReduce && (
              <Button type="button" variant="secondary" className="px-2.5 py-1 text-[13px] text-bad" disabled={pending} onClick={() => run("REDUCE")}>
                Reduce the payment
              </Button>
            )}
            <Button type="button" variant="quiet" className="px-2.5 py-1 text-[13px]" disabled={pending} onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
          {!canReduce && <p className="mt-1.5 text-ink-muted">Reducing the payment needs Cash &amp; Bank access.</p>}
          {error && <p className="mt-1.5 text-bad">{error}</p>}
        </div>
      )}
    </div>
  );
}
