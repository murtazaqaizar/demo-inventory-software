"use client";

import { useRef, useState, useTransition } from "react";
import { createCheque, setChequeStatus } from "./actions";
import { Button, Panel, Input, Label, Select, numInputClass } from "@/components/ui";
import { useSaveForm } from "@/lib/use-save-form";
// (Select is used by the clear-destination dropdown below)

export function AddCheque({ customers }: { customers: { id: string; name: string }[] }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // More than they owe: ask once, then save with the same details.
  const [overpay, setOverpay] = useState<string | null>(null);
  const [direction, setDirection] = useState("RECEIVED");
  const [from, setFrom] = useState("");
  const formRef = useRef<HTMLFormElement>(null);

  function save(confirmOverpay = false) {
    const form = formRef.current;
    if (!form) return;
    const fd = new FormData(form);
    if (confirmOverpay) fd.set("confirmOverpay", "1");
    setError(null);
    setOverpay(null);
    startTransition(async () => {
      const res = await createCheque(fd);
      if (res.ok) {
        form.reset();
        setDirection("RECEIVED");
        setFrom("");
      } else if (res.overpay) setOverpay(res.overpay);
      else setError(res.error ?? "Could not save the cheque.");
    });
  }

  const received = direction === "RECEIVED";
  return (
    <Panel pad>
      <h2 className="mb-3 font-semibold text-ink">Record cheque</h2>
      <form
        ref={formRef}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
        onChange={() => setOverpay(null)}
        className="grid grid-cols-1 gap-3 sm:grid-cols-6 sm:items-end"
      >
        <div className="sm:col-span-1">
          <Label htmlFor="ch-dir">Type</Label>
          <Select id="ch-dir" name="direction" value={direction} onChange={(e) => setDirection(e.target.value)}>
            <option value="RECEIVED">Received</option>
            <option value="ISSUED">Issued</option>
          </Select>
        </div>
        <div>
          <Label htmlFor="ch-no">Cheque #</Label>
          <Input id="ch-no" name="number" required />
        </div>
        <div>
          <Label htmlFor="ch-bank">Bank</Label>
          <Input id="ch-bank" name="bank" required />
        </div>
        <div>
          <Label htmlFor="ch-amt">Amount (Rs)</Label>
          <Input id="ch-amt" name="amountRs" type="number" step="0.01" min={0} required className={numInputClass} />
        </div>
        <div>
          <Label htmlFor="ch-date">Date</Label>
          <Input id="ch-date" name="chequeDate" type="date" />
        </div>
        <div>
          <Button type="submit" disabled={pending}>
            {pending ? "…" : "Add"}
          </Button>
        </div>
        {received && (
          <div className="sm:col-span-3">
            <Label htmlFor="ch-from">From which customer?</Label>
            <Select id="ch-from" name="from" value={from} required onChange={(e) => setFrom(e.target.value)}>
              <option value="">Choose…</option>
              <option value="OTHER">Not from a customer</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </div>
        )}
        {(!received || from === "OTHER") && (
          <div className="sm:col-span-3">
            <Label htmlFor="ch-party">{received ? "Who is it from? (optional)" : "To (party name, optional)"}</Label>
            <Input id="ch-party" name="partyName" />
          </div>
        )}
      </form>
      {received && from !== "" && from !== "OTHER" && (
        <p className="mt-2 text-[13px] text-ink-muted">
          This is saved as their payment and comes off what they owe. Don&apos;t enter it again on the customer&apos;s page.
        </p>
      )}
      {overpay && (
        <div className="mt-3 rounded-control border border-warn/30 bg-warn-soft p-3">
          <p className="text-[15px] text-ink">{overpay}</p>
          <Button type="button" variant="danger" className="mt-3" disabled={pending} onClick={() => save(true)}>
            {pending ? "Saving…" : "Save anyway"}
          </Button>
        </div>
      )}
      {error && <p className="mt-2 text-sm text-bad">{error}</p>}
    </Panel>
  );
}

export function ChequeStatusButtons({
  chequeId,
  direction,
  accounts,
}: {
  chequeId: string;
  direction: "RECEIVED" | "ISSUED";
  /** Accounts in use (client request 2026-12-18): which one the cheque went into / came out of. */
  accounts: { id: string; name: string; kind: "CASH" | "BANK" }[];
}) {
  // Kept after a refusal: the next press must use the account that is picked.
  const [state, form, pending] = useSaveForm(setChequeStatus, { keep: true });
  return (
    <form {...form} className="flex flex-wrap items-center gap-1">
      <input type="hidden" name="chequeId" value={chequeId} />
      {/* Which account: cashed in hand, or which bank it was deposited into
          (received) or drawn on (issued). */}
      <Select
        name="accountId"
        defaultValue={accounts.find((a) => a.kind === "BANK")?.id ?? accounts[0]?.id}
        className="w-40"
        aria-label={direction === "RECEIVED" ? "Cleared into" : "Paid from"}
      >
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {direction === "RECEIVED" ? "into" : "from"} {a.name}
          </option>
        ))}
      </Select>
      <button
        type="submit"
        name="status"
        value="CLEARED"
        disabled={pending}
        title={direction === "RECEIVED" ? "Cheque cleared — money received" : "Cheque cleared — money paid out"}
        className="rounded-control border border-ok/30 bg-ok-soft px-3 py-1.5 text-[13px] font-medium text-ok hover:brightness-95 disabled:opacity-50"
      >
        Cleared
      </button>
      <button
        type="submit"
        name="status"
        value="BOUNCED"
        disabled={pending}
        className="rounded-control border border-bad/30 bg-bad-soft px-3 py-1.5 text-[13px] font-medium text-bad hover:brightness-95 disabled:opacity-50"
      >
        Bounced
      </button>
      {state.error && <span className="text-[13px] text-bad">{state.error}</span>}
    </form>
  );
}
