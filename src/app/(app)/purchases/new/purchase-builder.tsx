"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createPurchase, updatePurchase } from "../actions";
import {
  Button,
  Input,
  Label,
  Panel,
  Select,
  StickyActionBar,
  TotalReadout,
} from "@/components/ui";
import { ProductPicker, type PickerProduct } from "@/components/product-picker";
import { LineColorSelect } from "@/components/line-color";
import { formatPKR } from "@/lib/money";
import { lineAmount, qtyStep, toMilli } from "@/lib/qty";
import { SHOP_LOCATION_ID, type LocationRef } from "@/lib/locations";
import type { AccountOption } from "@/lib/money-accounts";

// Same shape the billing screen feeds its picker, plus the cost side — on a
// purchase you want to see what this product last cost you while typing.
type ProductOpt = PickerProduct & { latestCostPaisa?: number };
type SupplierOpt = { id: string; name: string };
// qty is typed in the product's unit (pcs / m / ft); cost is per one unit.
type Line = { productId: string; colorId: string; qty: string; unitCostRs: string };

export type PaidBy = "CASH" | "BANK" | "CREDIT" | "NONE";

// Editing an existing purchase: same form, prefilled, saving through updatePurchase.
// `id` is blank when the form is prefilled from a purchase order being received.
export type PurchaseInitial = {
  id: string;
  supplierId: string;
  isImport: boolean;
  // How it was paid (client request 2026-12-08). NONE = an old purchase from
  // before money was tracked; only offered when editing one of those.
  paidBy: PaidBy;
  paidFromAccountId?: string | null; // which Cash / Bank account (2026-12-18)
  freightRs: string;
  dutyRs: string;
  clearingRs: string;
  transportRs: string;
  notes: string;
  lines: Line[];
  locationId?: string; // where it was received (client C); blank = Shop
  // Bought for an outside sale (client request 2026-12-10): recorded as a
  // purchase (supplier, money) but adds nothing to stock.
  noStock?: boolean;
};

// The "Receive into" choice that means: don't add these goods to stock.
const NO_STOCK = "__no_stock__";

// A half-entered purchase is real work — a stray refresh, a closed tab or a
// dead battery used to throw it away and drop you back on an empty form. The
// draft is kept in localStorage as you type and cleared the moment it saves.
// Only for NEW purchases: when editing, a refresh should show what's actually
// in the database, not a stale draft sitting on top of it.
const DRAFT_KEY = "purchase-draft:new";

type Draft = Omit<PurchaseInitial, "id" | "paidBy"> & { paidBy?: PaidBy; onCredit?: boolean };

export function PurchaseBuilder({
  products,
  suppliers,
  initial,
  locations = [],
  purchaseOrder,
  accounts = [],
}: {
  /** Cash / Bank / wallet accounts in use (client request 2026-12-18). */
  accounts?: AccountOption[];
  products: ProductOpt[];
  suppliers: SupplierOpt[];
  initial?: PurchaseInitial;
  /** Receiving this purchase order: saving creates the purchase and marks the order received. */
  purchaseOrder?: { id: string; label: string };
  /** Stock locations (client C). With fewer than two, no "Receive into" choice is shown. */
  locations?: LocationRef[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // "The supplier was already paid for this": shown once, saved again on purpose.
  const [alreadyPaid, setAlreadyPaid] = useState<string | null>(null);
  const isEdit = Boolean(initial?.id);
  // No local draft when editing or receiving an order: the form shows the database.
  const noDraft = Boolean(initial);
  const legacyUnpaid = isEdit && initial?.paidBy === "NONE";

  const [supplierId, setSupplierId] = useState(initial?.supplierId ?? "");
  const [isImport, setIsImport] = useState(initial?.isImport ?? false);
  const [paidBy, setPaidBy] = useState<PaidBy>(initial?.paidBy ?? "CASH");
  const [paidFromAccountId, setPaidFromAccountId] = useState(initial?.paidFromAccountId ?? "");
  const payChoices = paidBy === "CASH" || paidBy === "BANK" ? accounts.filter((a) => a.kind === paidBy) : [];
  const payAccount = payChoices.find((a) => a.id === paidFromAccountId) ?? payChoices[0];
  const [freightRs, setFreightRs] = useState(initial?.freightRs ?? "0");
  const [dutyRs, setDutyRs] = useState(initial?.dutyRs ?? "0");
  const [clearingRs, setClearingRs] = useState(initial?.clearingRs ?? "0");
  const [transportRs, setTransportRs] = useState(initial?.transportRs ?? "0");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [locationId, setLocationId] = useState(
    initial?.noStock ? NO_STOCK : (initial?.locationId ?? SHOP_LOCATION_ID)
  );
  const noStock = locationId === NO_STOCK;
  const [lines, setLines] = useState<Line[]>(
    initial?.lines?.length ? initial.lines : [{ productId: "", colorId: "", qty: "", unitCostRs: "" }]
  );
  const [restored, setRestored] = useState(false);

  // Restore on mount. Reading localStorage during render would break hydration,
  // so this runs after the first paint and then marks the draft loaded.
  const loadedRef = useRef(false);
  useEffect(() => {
    if (noDraft || loadedRef.current) return;
    loadedRef.current = true;
    try {
      const raw = window.localStorage.getItem(DRAFT_KEY);
      if (!raw) return;
      const d = JSON.parse(raw) as Draft;
      const hasContent =
        d.lines?.some((l) => l.productId || l.qty || l.unitCostRs) ||
        d.supplierId ||
        d.notes;
      if (!hasContent) return;

      // Setting state from an effect is deliberate here. The draft lives in
      // localStorage, which the server cannot see; reading it during render
      // would make the client's first paint disagree with the server HTML and
      // break hydration. Restoring after mount is the one safe moment.
      /* eslint-disable react-hooks/set-state-in-effect */
      setSupplierId(d.supplierId ?? "");
      setIsImport(Boolean(d.isImport));
      setPaidBy(d.paidBy && d.paidBy !== "NONE" ? d.paidBy : d.onCredit ? "CREDIT" : "CASH");
      setFreightRs(d.freightRs ?? "0");
      setDutyRs(d.dutyRs ?? "0");
      setClearingRs(d.clearingRs ?? "0");
      setTransportRs(d.transportRs ?? "0");
      setNotes(d.notes ?? "");
      if (d.noStock) setLocationId(NO_STOCK);
      else if (d.locationId && locations.some((l) => l.id === d.locationId)) setLocationId(d.locationId);
      setPaidFromAccountId(d.paidFromAccountId ?? "");
      // Drafts saved before decimal units used `pieces` for the quantity.
      if (d.lines?.length)
        setLines(d.lines.map((l) => ({ ...l, colorId: l.colorId ?? "", qty: l.qty ?? (l as { pieces?: string }).pieces ?? "" })));
      setRestored(true);
      /* eslint-enable react-hooks/set-state-in-effect */
    } catch {
      // A corrupt or unreadable draft must never block entering a purchase.
    }
  }, [noDraft, locations]);

  // Persist on every change, once the restore pass has run — otherwise the
  // empty initial state would overwrite the draft before it is read back.
  useEffect(() => {
    if (noDraft || !loadedRef.current) return;
    const draft: Draft = {
      supplierId,
      isImport,
      paidBy,
      freightRs,
      dutyRs,
      clearingRs,
      transportRs,
      notes,
      locationId: noStock ? undefined : locationId,
      noStock,
      paidFromAccountId,
      lines,
    };
    try {
      window.localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch {
      // Private mode / full quota — saving still works, you just lose the draft.
    }
  }, [noDraft, supplierId, isImport, paidBy, freightRs, dutyRs, clearingRs, transportRs, notes, locationId, noStock, paidFromAccountId, lines]);

  function clearDraft() {
    try {
      window.localStorage.removeItem(DRAFT_KEY);
    } catch {
      /* nothing to do */
    }
  }

  function discardDraft() {
    clearDraft();
    setSupplierId("");
    setIsImport(false);
    setPaidBy("CASH");
    setFreightRs("0");
    setDutyRs("0");
    setClearingRs("0");
    setTransportRs("0");
    setNotes("");
    setLocationId(SHOP_LOCATION_ID);
    setPaidFromAccountId("");
    setLines([{ productId: "", colorId: "", qty: "", unitCostRs: "" }]);
    setRestored(false);
  }

  const totalValuePaisa = useMemo(
    () =>
      lines.reduce((s, l) => {
        const milli = toMilli(l.qty || 0) || 0;
        const cost = Number(l.unitCostRs) || 0;
        return s + lineAmount(milli, Math.round(cost * 100));
      }, 0),
    [lines]
  );
  const extrasPaisa = useMemo(
    () =>
      [freightRs, dutyRs, clearingRs, transportRs].reduce(
        (s, v) => s + Math.round((Number(v) || 0) * 100),
        0
      ),
    [freightRs, dutyRs, clearingRs, transportRs]
  );

  function updateLine(i: number, patch: Partial<Line>) {
    setLines((prev) => prev.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  }
  function addLine() {
    setLines((prev) => [...prev, { productId: "", colorId: "", qty: "", unitCostRs: "" }]);
  }
  function removeLine(i: number) {
    setLines((prev) => prev.filter((_, idx) => idx !== i));
  }

  function submit(confirmPaid = false) {
    setError(null);
    setAlreadyPaid(null);
    // Only an empty row may be left out. Dropping a half-filled one would lose
    // goods (and money) the total on screen still shows.
    const half = lines.findIndex((l) => (l.productId || Number(l.qty) > 0 || Number(l.unitCostRs) > 0) && !(l.productId && Number(l.qty) > 0));
    if (half >= 0) {
      setError(`Line ${half + 1}: ${lines[half].productId ? "enter the quantity" : "pick the product"}, or remove the line.`);
      return;
    }
    const items = lines
      .filter((l) => l.productId && Number(l.qty) > 0)
      .map((l) => ({
        productId: l.productId,
        colorId: l.colorId || undefined,
        qty: Number(l.qty),
        unitCostRs: Number(l.unitCostRs) || 0,
      }));
    if (items.length === 0) {
      setError("Add at least one line with a product and quantity.");
      return;
    }
    const noColor = lines.find((l) => l.productId && !l.colorId && (products.find((p) => p.id === l.productId)?.colors?.length ?? 0) > 0);
    if (noColor) {
      setError(`Pick a color for ${products.find((p) => p.id === noColor.productId)?.name}.`);
      return;
    }
    if (paidBy === "CREDIT" && !supplierId) {
      setError("Pick the supplier for a credit purchase.");
      return;
    }
    const payload = {
      supplierId: supplierId || undefined,
      isImport,
      paidBy,
      paidFromAccountId: payAccount?.id,
      purchaseOrderId: purchaseOrder?.id,
      freightRs: Number(freightRs) || 0,
      dutyRs: Number(dutyRs) || 0,
      clearingRs: Number(clearingRs) || 0,
      transportRs: Number(transportRs) || 0,
      notes: notes || undefined,
      locationId: noStock ? undefined : locationId,
      noStock,
      items,
    };
    startTransition(async () => {
      const res = isEdit && initial
        ? await updatePurchase({ ...payload, purchaseId: initial.id, confirmPaid })
        : await createPurchase(payload);
      if (res.ok) {
        clearDraft(); // it's in the database now
        // Land on the saved purchase so you can check what you just entered.
        router.push(res.purchaseId ? `/purchases/${res.purchaseId}` : "/purchases");
        router.refresh();
      } else if (res.alreadyPaid) setAlreadyPaid(res.alreadyPaid);
      else setError(res.error ?? "Could not save purchase.");
    });
  }

  return (
    <div className="space-y-6">
      {restored && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-warn/30 bg-warn-soft px-4 py-3 text-[15px] text-warn">
          <span>
            Restored the purchase you were entering. It hasn&apos;t been saved yet — check it and
            press Save.
          </span>
          <button
            type="button"
            onClick={discardDraft}
            className="shrink-0 underline hover:no-underline"
          >
            Start fresh instead
          </button>
        </div>
      )}

      <Panel pad>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <div>
            <Label htmlFor="supplier">Supplier</Label>
            <Select id="supplier" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              <option value="">— none / cash purchase —</option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </div>
          <div className="flex items-end gap-6">
            <label className="flex items-center gap-2 text-sm text-ink-muted">
              <input type="checkbox" checked={isImport} onChange={(e) => setIsImport(e.target.checked)} />
              Import (landed cost)
            </label>
          </div>
          <div>
            <Label htmlFor="paid-by">Paid by</Label>
            <Select id="paid-by" value={paidBy} onChange={(e) => {
                setPaidBy(e.target.value as PaidBy);
                setAlreadyPaid(null); // asked about the old choice
              }}>
              <option value="CASH">Cash in hand</option>
              <option value="BANK">Bank / wallet</option>
              <option value="CREDIT">On credit (add to what I owe the supplier)</option>
              {legacyUnpaid && <option value="NONE">Not recorded (old purchase)</option>}
            </Select>
            {payChoices.length > 1 && (
              <Select
                aria-label="Paid from account"
                className="mt-2"
                value={payAccount?.id}
                onChange={(e) => setPaidFromAccountId(e.target.value)}
              >
                {payChoices.map((a) => (
                  <option key={a.id} value={a.id}>
                    from {a.name}
                  </option>
                ))}
              </Select>
            )}
            <p className="mt-1.5 text-[13px] text-ink-muted">
              {paidBy === "CREDIT"
                ? "Pay the supplier later from the Suppliers page."
                : paidBy === "NONE"
                  ? "Left as it was: this old purchase changes no cash or bank balance."
                  : `${formatPKR(totalValuePaisa + extrasPaisa)} comes out of ${payAccount?.name ?? (paidBy === "CASH" ? "Cash in Hand" : "the Bank")}.`}
            </p>
          </div>
          <div>
            <Label htmlFor="receive-into">Receive into</Label>
            <Select id="receive-into" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
              {locations.length > 0 ? (
                locations.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))
              ) : (
                <option value={SHOP_LOCATION_ID}>Shop</option>
              )}
              <option value={NO_STOCK}>Don&apos;t add to stock (bought for outside sale)</option>
            </Select>
            <p className="mt-1.5 text-[13px] text-ink-muted">
              {noStock
                ? "Recorded for the supplier and the money only: stock does not change. When you sell it, use a custom item (from outside) on the bill and put this cost on it."
                : locations.length > 1
                  ? "The stock lands here. Move it later with a transfer."
                  : "The stock is added to the shop."}
            </p>
          </div>
        </div>

        {isImport && (
          <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
            <div>
              <Label htmlFor="freight">Freight (Rs)</Label>
              <Input id="freight" type="number" min={0} step="0.01" value={freightRs} onChange={(e) => setFreightRs(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="duty">Customs duty (Rs)</Label>
              <Input id="duty" type="number" min={0} step="0.01" value={dutyRs} onChange={(e) => setDutyRs(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="clearing">Clearing (Rs)</Label>
              <Input id="clearing" type="number" min={0} step="0.01" value={clearingRs} onChange={(e) => setClearingRs(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="transport">Local transport (Rs)</Label>
              <Input id="transport" type="number" min={0} step="0.01" value={transportRs} onChange={(e) => setTransportRs(e.target.value)} />
            </div>
          </div>
        )}

        <div className="mt-4">
          <Label htmlFor="notes">Notes</Label>
          <Input
            id="notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Bilty no., invoice ref… (optional)"
          />
        </div>
      </Panel>

      <Panel pad>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-semibold text-ink">{noStock ? "Items bought (not added to stock)" : "Items received"}</h2>
          <Button type="button" variant="secondary" onClick={addLine} className="px-3 py-1.5">
            + Add line
          </Button>
        </div>

        <div className="space-y-3">
          {lines.map((l, i) => {
            // No unit until a product is picked — neutral labels instead of "pcs".
            const unit = products.find((x) => x.id === l.productId)?.unit ?? null;
            return (
            <div key={i} className="space-y-2">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_120px_140px_auto] sm:items-center">
              <ProductPicker
                products={products}
                value={l.productId}
                onChange={(productId) => {
                  // Prefill the cost with what this product last cost, so an
                  // unchanged price is one less thing to retype.
                  const p = products.find((x) => x.id === productId);
                  const patch: Partial<Line> = { productId, colorId: p?.colors?.length === 1 ? p.colors[0].id : "" };
                  if (!l.unitCostRs && p?.latestCostPaisa) {
                    patch.unitCostRs = String(p.latestCostPaisa / 100);
                  }
                  updateLine(i, patch);
                }}
                placeholder="Type to search product…"
              />
              <Input
                type="number"
                min={0}
                step={qtyStep(unit)}
                placeholder={unit ? `Qty (${unit.short})` : "Qty"}
                aria-label={unit ? `Quantity in ${unit.short}` : "Quantity"}
                value={l.qty}
                onChange={(e) => updateLine(i, { qty: e.target.value })}
              />
              <Input
                type="number"
                min={0}
                step="0.01"
                placeholder={unit ? `Cost/${unit.short} Rs` : "Cost Rs"}
                aria-label={unit ? `Cost per ${unit.name.toLowerCase()} in rupees` : "Cost in rupees"}
                value={l.unitCostRs}
                onChange={(e) => updateLine(i, { unitCostRs: e.target.value })}
              />
              <Button
                type="button"
                variant="secondary"
                onClick={() => removeLine(i)}
                className="px-3 py-2"
                disabled={lines.length === 1}
              >
                ✕
              </Button>
            </div>
              {(() => {
                const p = products.find((x) => x.id === l.productId);
                return p && (p.colors?.length ?? 0) > 0 ? (
                  <LineColorSelect product={p} value={l.colorId} onChange={(colorId) => updateLine(i, { colorId })} />
                ) : null;
              })()}
            </div>
            );
          })}
        </div>

        <div className="mt-4 space-y-1 border-t border-line pt-4 text-sm">
          <div className="flex justify-between">
            <span className="text-ink-muted">Goods value</span>
            <span className="font-medium">{formatPKR(totalValuePaisa)}</span>
          </div>
          {isImport && (
            <div className="flex justify-between">
              <span className="text-ink-muted">Landed extras</span>
              <span className="font-medium">{formatPKR(extrasPaisa)}</span>
            </div>
          )}
          <div className="flex justify-between text-base">
            <span className="font-medium text-ink-muted">Total landed cost</span>
            <span className="font-semibold text-ink">
              {formatPKR(totalValuePaisa + extrasPaisa)}
            </span>
          </div>
        </div>
      </Panel>

      {error && <p className="text-[13px] text-bad">{error}</p>}
      {alreadyPaid && (paidBy === "CASH" || paidBy === "BANK") && (
        <Panel className="border-warn/30 bg-warn-soft p-4">
          <p className="text-[15px] text-ink">{alreadyPaid}</p>
          <Button type="button" variant="danger" className="mt-3" disabled={pending} onClick={() => submit(true)}>
            {pending ? "Saving…" : "Save anyway"}
          </Button>
        </Panel>
      )}

      <StickyActionBar>
        <div className="flex flex-wrap items-baseline gap-x-8 gap-y-2">
          <TotalReadout label="Goods value" value={formatPKR(totalValuePaisa)} />
          <TotalReadout
            label="Total landed cost"
            value={formatPKR(totalValuePaisa + extrasPaisa)}
          />
        </div>
        <div className="flex gap-2.5">
          <Button
            type="button"
            variant="secondary"
            onClick={() =>
              router.push(isEdit && initial ? `/purchases/${initial.id}` : purchaseOrder ? `/purchase-orders/${purchaseOrder.id}/print` : "/purchases")
            }
          >
            Cancel
          </Button>
          <Button type="button" onClick={() => submit()} disabled={pending}>
            {pending ? "Saving…" : isEdit ? "Save changes" : purchaseOrder ? (noStock ? `Save ${purchaseOrder.label} as received (not into stock)` : `Receive ${purchaseOrder.label} into stock`) : "Save purchase"}
          </Button>
        </div>
      </StickyActionBar>
    </div>
  );
}
