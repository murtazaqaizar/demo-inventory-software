"use client";

// Money received or paid against documents (client request 2026-12-08):
// customer payments against bills, supplier payments against credit purchases.
// The same two widgets serve both; the server action decides what it means.
// Customer side (from Dennis): cheque number/bank when paid by cheque, and the
// "more than they owe" warning the server sends back (`overpay`), confirmed
// with Pay anyway.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Label, Select } from "@/components/ui";
import { formatPKR } from "@/lib/money";
import type { AccountOption } from "@/lib/money-accounts";

export type OpenDoc = { id: string; number: number; date: string; owingPaisa: number };
type Result = { ok: boolean; error?: string; overpay?: string };

const toRs = (paisa: number) => String(paisa / 100);
const toPaisa = (rs: string) => Math.round((Number(rs) || 0) * 100);

export function PayAgainst({
  hidden,
  docs,
  fieldPrefix,
  docWord,
  methods,
  submitLabel,
  action,
  chequeMethod,
  accounts = [],
  accountKinds = {},
  accountLabel = "Into",
}: {
  /** Cash / Bank / wallet accounts in use (client request 2026-12-18). */
  accounts?: AccountOption[];
  /** Which kind of account each method's money uses, e.g. { CASH: "CASH", ONLINE: "BANK" }. */
  accountKinds?: Record<string, "CASH" | "BANK">;
  /** "Into" for money received, "Paid from" for money paid out. */
  accountLabel?: string;
  /** Extra form fields, e.g. { customerId }. */
  hidden: Record<string, string>;
  docs: OpenDoc[];
  /** Field name per document: `${fieldPrefix}${id}` = rupees. */
  fieldPrefix: string;
  /** "bill" / "purchase" — used in the labels. */
  docWord: string;
  methods: { value: string; label: string }[];
  submitLabel: string;
  action: (fd: FormData) => Promise<Result>;
  /** The method value that needs cheque number and bank, if any. */
  chequeMethod?: string;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [typedRs, setTypedRs] = useState("");
  // Until an amount is typed, the amount is the total of the ticked documents.
  const [typed, setTyped] = useState(false);
  const [method, setMethod] = useState(methods[0]?.value ?? "");
  const [note, setNote] = useState("");
  // docId -> rupees put against that document; present = ticked.
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [chequeNumber, setChequeNumber] = useState("");
  const [chequeBank, setChequeBank] = useState("");
  // Warning from the server; the next submit confirms it.
  const [overpay, setOverpay] = useState<string | null>(null);
  const isCheque = Boolean(chequeMethod) && method === chequeMethod;
  // Which account: only asked when this method's kind has more than one.
  const kind = accountKinds[method];
  const choices = kind ? accounts.filter((a) => a.kind === kind) : [];
  const [accountId, setAccountId] = useState("");
  const pickedAccount = choices.find((a) => a.id === accountId)?.id ?? choices[0]?.id ?? "";

  const linkedPaisa = Object.values(picked).reduce((s, v) => s + toPaisa(v), 0);
  const amountRs = typed ? typedRs : linkedPaisa > 0 ? toRs(linkedPaisa) : "";
  const amountPaisa = toPaisa(amountRs);
  const advancePaisa = amountPaisa - linkedPaisa;

  function toggle(d: OpenDoc, on: boolean) {
    setPicked((prev) => {
      const next = { ...prev };
      if (!on) {
        delete next[d.id];
        return next;
      }
      // Fill with what it owes, or — once an amount is typed — with what is left
      // of it (the full owing again if nothing is left, so the warning shows).
      const used = Object.values(prev).reduce((s, v) => s + toPaisa(v), 0);
      const left = typed ? Math.max(0, amountPaisa - used) : d.owingPaisa;
      next[d.id] = toRs(Math.min(d.owingPaisa, left || d.owingPaisa));
      return next;
    });
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setDone(null);
    if (advancePaisa < 0) {
      setError(`The ${docWord}s add up to more than the amount.`);
      return;
    }
    const fd = new FormData();
    for (const [k, v] of Object.entries(hidden)) fd.set(k, v);
    fd.set("amountRs", amountRs);
    fd.set("method", method);
    if (pickedAccount) fd.set("accountId", pickedAccount);
    if (note) fd.set("note", note);
    if (isCheque) {
      fd.set("chequeNumber", chequeNumber);
      if (chequeBank) fd.set("chequeBank", chequeBank);
    }
    if (overpay) fd.set("confirmOverpay", "1");
    for (const [id, rs] of Object.entries(picked)) fd.set(`${fieldPrefix}${id}`, rs);
    start(async () => {
      const res = await action(fd);
      if (!res.ok) {
        if (res.overpay) setOverpay(res.overpay);
        else setError(res.error ?? "Could not save the payment.");
        return;
      }
      setOverpay(null);
      setChequeNumber("");
      setChequeBank("");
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
              setOverpay(null);
            }}
            className="font-mono"
            required
          />
        </div>
        <div>
          <Label htmlFor="pay-method">By</Label>
          <Select id="pay-method" value={method} onChange={(e) => setMethod(e.target.value)}>
            {methods.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {choices.length > 1 && (
        <div>
          <Label htmlFor="pay-account">{accountLabel}</Label>
          <Select id="pay-account" value={pickedAccount} onChange={(e) => setAccountId(e.target.value)}>
            {choices.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
        </div>
      )}

      {isCheque && (
        <div className="grid grid-cols-2 gap-2">
          <div>
            <Label htmlFor="pay-cheque-no">Cheque #</Label>
            <Input id="pay-cheque-no" value={chequeNumber} onChange={(e) => setChequeNumber(e.target.value)} required />
          </div>
          <div>
            <Label htmlFor="pay-cheque-bank">Bank</Label>
            <Input id="pay-cheque-bank" value={chequeBank} onChange={(e) => setChequeBank(e.target.value)} />
          </div>
        </div>
      )}

      {docs.length > 0 && (
        <fieldset className="min-w-0">
          <legend className="mb-1 text-[13px] font-medium text-ink-muted">Against {docWord}s (optional)</legend>
          <div className="max-h-56 space-y-1.5 overflow-y-auto">
            {docs.map((d) => {
              const on = d.id in picked;
              return (
                <div key={d.id} className="flex items-center gap-2 text-[14px]">
                  <label className="flex min-w-0 flex-1 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={(e) => {
                        toggle(d, e.target.checked);
                        setOverpay(null);
                      }}
                    />
                    <span className="truncate">
                      #{d.number} <span className="text-ink-muted">· {d.date} · owes {formatPKR(d.owingPaisa)}</span>
                    </span>
                  </label>
                  {on && (
                    // Fixed-width wrapper: Input carries w-full, so a width class on it
                    // would lose to that and push the row past the card.
                    <div className="w-28 shrink-0">
                      <Input
                        type="number"
                        step="0.01"
                        min={0}
                        aria-label={`Amount for ${docWord} ${d.number}`}
                        value={picked[d.id]}
                        onChange={(e) => {
                          setPicked((p) => ({ ...p, [d.id]: e.target.value }));
                          setOverpay(null);
                        }}
                        className="text-right font-mono"
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {linkedPaisa > 0 && (
            <p className={`mt-2 text-[13px] ${advancePaisa < 0 ? "text-bad" : "text-ink-muted"}`}>
              Against {docWord}s {formatPKR(linkedPaisa)}
              {advancePaisa > 0 && ` · advance ${formatPKR(advancePaisa)}`}
              {advancePaisa < 0 && ` · ${formatPKR(-advancePaisa)} more than the amount`}
            </p>
          )}
        </fieldset>
      )}

      <div>
        <Label htmlFor="pay-note">Note</Label>
        <Input id="pay-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional" />
      </div>
      {overpay && <p className="text-[13px] text-warn">{overpay}</p>}
      <Button type="submit" variant={overpay ? "danger" : "primary"} className="w-full" disabled={pending}>
        {pending ? "Saving…" : overpay ? "Pay anyway" : submitLabel}
      </Button>
      {error && <p className="text-[13px] text-bad">{error}</p>}
      {done && <p className="text-[13px] text-ok">{done}</p>}
    </form>
  );
}

// One document on a payment, with "Remove": asks whether the money stays as
// advance or comes off the payment, every time.
export function LinkedDocRow({
  allocationId,
  label,
  amountPaisa,
  canRemove,
  canReduce,
  reduceNote,
  remove,
}: {
  allocationId: string;
  label: string;
  amountPaisa: number;
  /** May take it off the payment at all; without it the row is only shown. */
  canRemove: boolean;
  canReduce: boolean;
  /** Why "Reduce" is missing, or what it does. */
  reduceNote?: string;
  remove: (input: { allocationId: string; mode: "ADVANCE" | "REDUCE" }) => Promise<Result>;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function run(mode: "ADVANCE" | "REDUCE") {
    setError(null);
    start(async () => {
      const res = await remove({ allocationId, mode });
      if (!res.ok) setError(res.error ?? "Could not remove it.");
      else {
        setOpen(false);
        router.refresh();
      }
    });
  }

  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span>{label}</span>
        <span className="flex items-baseline gap-3">
          <span className="font-mono text-ink-muted">{formatPKR(amountPaisa)}</span>
          {canRemove && !open && (
            <button type="button" className="text-[13px] text-ink-muted underline hover:text-bad" onClick={() => setOpen(true)}>
              Remove
            </button>
          )}
        </span>
      </div>
      {open && (
        <div className="mt-1 rounded-control border border-line bg-surface-alt p-2 text-[13px]">
          <p className="mb-2 text-ink">
            Take {label} ({formatPKR(amountPaisa)}) off this payment. What happens to the money?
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
          {(reduceNote ?? (!canReduce ? "Reducing the payment needs Cash & Bank access." : null)) && (
            <p className="mt-1.5 text-ink-muted">{reduceNote ?? "Reducing the payment needs Cash & Bank access."}</p>
          )}
          {error && <p className="mt-1.5 text-bad">{error}</p>}
        </div>
      )}
    </div>
  );
}

// The advance part of a payment (money not against any document), with "Put
// against bill": ties it to a document the customer still owes on (client
// request 2026-12-09). No money moves and the payment keeps its date.
export function AdvanceRow({
  canLink,
  paymentId,
  advancePaisa,
  docs,
  docWord,
  link,
}: {
  /** May put it against a document; without it the row is only shown. */
  canLink: boolean;
  paymentId: string;
  advancePaisa: number;
  /** Documents that can take money: what each owes before any advance. */
  docs: OpenDoc[];
  /** "bill" / "purchase" — used in the labels. */
  docWord: string;
  link: (input: { paymentId: string; invoiceId: string; amountRs: number }) => Promise<Result>;
}) {
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [docId, setDocId] = useState(docs[0]?.id ?? "");
  const fits = (id: string) => Math.min(advancePaisa, docs.find((d) => d.id === id)?.owingPaisa ?? 0);
  const [amountRs, setAmountRs] = useState(toRs(fits(docs[0]?.id ?? "")));

  function pick(id: string) {
    setDocId(id);
    setAmountRs(toRs(fits(id)));
  }

  function save() {
    setError(null);
    start(async () => {
      const res = await link({ paymentId, invoiceId: docId, amountRs: Number(amountRs) });
      // The action refreshes the page itself (next/cache refresh()).
      if (!res.ok) setError(res.error ?? "Could not save it.");
      else setOpen(false);
    });
  }

  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-ink-muted">
        <span>Advance (not against a {docWord})</span>
        <span className="flex items-baseline gap-3">
          <span className="font-mono">{formatPKR(advancePaisa)}</span>
          {canLink && !open && docs.length > 0 && (
            <button type="button" className="text-[13px] underline hover:text-ink" onClick={() => setOpen(true)}>
              Put against {docWord}
            </button>
          )}
        </span>
      </div>
      {open && (
        <div className="mt-1 rounded-control border border-line bg-surface-alt p-2 text-[13px]">
          <p className="mb-2 text-ink">
            Which {docWord} was this money for? The payment keeps its date; no money moves.
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1">
              <Label htmlFor={`link-doc-${paymentId}`}>{docWord[0].toUpperCase() + docWord.slice(1)}</Label>
              <Select id={`link-doc-${paymentId}`} value={docId} onChange={(e) => pick(e.target.value)}>
                {docs.map((d) => (
                  <option key={d.id} value={d.id}>
                    #{d.number} · {d.date} · owes {formatPKR(d.owingPaisa)}
                  </option>
                ))}
              </Select>
            </div>
            <div className="w-32 shrink-0">
              <Label htmlFor={`link-amt-${paymentId}`}>Amount (Rs)</Label>
              <Input
                id={`link-amt-${paymentId}`}
                type="number"
                step="0.01"
                min={0}
                value={amountRs}
                onChange={(e) => setAmountRs(e.target.value)}
                className="text-right font-mono"
              />
            </div>
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button type="button" className="px-2.5 py-1 text-[13px]" disabled={pending || !docId} onClick={save}>
              {pending ? "Saving…" : "Save"}
            </Button>
            <Button type="button" variant="quiet" className="px-2.5 py-1 text-[13px]" disabled={pending} onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
          {error && <p className="mt-1.5 text-bad">{error}</p>}
        </div>
      )}
    </div>
  );
}
