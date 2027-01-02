"use client";

import { createSupplier, recordSupplierPayment, restoreSupplier } from "./actions";
import { Button, Panel, Input, Label, Select } from "@/components/ui";
import { useSaveForm } from "@/lib/use-save-form";

export function AddSupplier() {
  const [state, form, pending] = useSaveForm(createSupplier);
  return (
    <Panel pad>
      <h2 className="mb-3 font-semibold text-ink">Add supplier</h2>
      <form {...form} className="grid grid-cols-1 gap-3 sm:grid-cols-4 sm:items-end">
        <div>
          <Label htmlFor="s-name">Name</Label>
          <Input id="s-name" name="name" required placeholder="Local Supplier Co." />
        </div>
        <div>
          <Label htmlFor="s-phone">Phone</Label>
          <Input id="s-phone" name="phone" placeholder="03xx-xxxxxxx" />
        </div>
        <div>
          <Label htmlFor="s-notes">Notes</Label>
          <Input id="s-notes" name="notes" placeholder="optional" />
        </div>
        <div>
          <Button type="submit" disabled={pending}>
            {pending ? "Saving…" : "Add supplier"}
          </Button>
        </div>
      </form>
      {state.error && <p className="mt-2 text-sm text-bad">{state.error}</p>}
    </Panel>
  );
}

export function SupplierPayment({ supplierId }: { supplierId: string }) {
  const [state, form, pending, setState] = useSaveForm(recordSupplierPayment);
  return (
    // The "more than you owe" answer is for the amount it was asked about.
    <form {...form} onChange={() => state.overpay && setState({ ok: false })} className="flex flex-wrap items-center gap-1">
      <input type="hidden" name="supplierId" value={supplierId} />
      {/* The server warned that this is more than is owed; sending again confirms it. */}
      {state.overpay && <input type="hidden" name="confirmOverpay" value="1" />}
      <Input
        name="amountRs"
        type="number"
        step="0.01"
        min={0}
        placeholder="Pay Rs"
        className="w-28"
        aria-label="Payment amount in rupees"
        required
      />
      <Select name="method" defaultValue="CASH" className="w-24" aria-label="Paid from">
        <option value="CASH">Cash</option>
        <option value="BANK">Bank</option>
      </Select>
      <Button type="submit" variant={state.overpay ? "danger" : "secondary"} disabled={pending} className="px-3 py-2">
        {pending ? "…" : state.overpay ? "Pay anyway" : "Pay"}
      </Button>
      {state.overpay && <span className="basis-full text-[13px] text-warn">{state.overpay}</span>}
      {state.error && <span className="text-[13px] text-bad">{state.error}</span>}
    </form>
  );
}

export function RestoreSupplier({ supplierId }: { supplierId: string }) {
  const [state, form, pending] = useSaveForm(restoreSupplier);
  return (
    <form {...form}>
      <input type="hidden" name="supplierId" value={supplierId} />
      <Button type="submit" variant="secondary" disabled={pending} className="px-3 py-1.5">
        {pending ? "…" : "Restore"}
      </Button>
      {state.error && <span className="ml-1 text-xs text-bad">{state.error}</span>}
    </form>
  );
}
