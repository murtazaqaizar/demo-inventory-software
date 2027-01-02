"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createReturn, getReturnBills, type ReturnBill } from "./actions";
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
import { PIECE, PIECE_UNIT_ID, formatQty, lineAmount, qtyStep, toMilli, type Unit, type UnitOption } from "@/lib/qty";
import { lineKey, settleReturn } from "@/lib/return-credit";
import { SHOP_LOCATION_ID, type LocationRef } from "@/lib/locations";

type CustomerOpt = { id: string; name: string; isCash: boolean };
// "custom" credits a free-text bill line (goods bought from outside): money only, no stock.
type Line = { kind: "stock" | "custom"; productId: string; colorId: string; description: string; unitId: string; qty: string; rateRs: string; costRs: string }; // costRs: custom lines only

const emptyLine: Line = { kind: "stock", productId: "", colorId: "", description: "", unitId: PIECE_UNIT_ID, qty: "", rateRs: "", costRs: "" };

export function ReturnBuilder({
  products: inList,
  customers,
  units,
  locations = [],
}: {
  products: PickerProduct[];
  customers: CustomerOpt[];
  units: UnitOption[]; // for custom lines
  /** Stock locations (client C). With fewer than two, no "Return into" choice is shown. */
  locations?: LocationRef[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [customerId, setCustomerId] = useState(customers[0]?.id ?? "");
  const [pickedRefund, setRefundMethod] = useState<"CREDIT_TO_ACCOUNT" | "CASH_REFUND">("CREDIT_TO_ACCOUNT");
  // A walk-in has no account to credit, so their refund is always cash.
  const walkIn = customers.find((c) => c.id === customerId)?.isCash ?? false;
  const refundMethod = walkIn ? "CASH_REFUND" : pickedRefund;
  const [reason, setReason] = useState("");
  const [locationId, setLocationId] = useState(SHOP_LOCATION_ID);
  const [lines, setLines] = useState<Line[]>([{ ...emptyLine }]);
  // The bill the goods came from. Naming it lets the server refuse more than was
  // sold, and refuse voiding that bill later (the goods would come back twice).
  const [bills, setBills] = useState<{ customerId: string; list: ReturnBill[] } | null>(null);
  const [invoiceId, setInvoiceId] = useState("");
  const [moreThanSold, setMoreThanSold] = useState<string | null>(null);
  useEffect(() => {
    if (!customerId) return;
    let current = true;
    getReturnBills(customerId)
      .then((list) => current && setBills({ customerId, list }))
      .catch(() => current && setBills({ customerId, list: [] }));
    return () => {
      current = false;
    };
  }, [customerId]);
  const billChoices = bills?.customerId === customerId ? bills.list : null;

  const bill = billChoices?.find((b) => b.id === invoiceId);

  // What can be picked: the products in the list, those of the bill deleted since,
  // and the colors the bill has that were taken off their product since.
  const productsFor = (from: ReturnBill | undefined) =>
    from
      ? [...inList, ...from.hidden.filter((h) => !inList.some((p) => p.id === h.id))].map((p) => {
          const more = p.colors?.length ? (from.colors[p.id] ?? []).filter((c) => !p.colors!.some((x) => x.id === c.id)) : [];
          return more.length ? { ...p, colors: [...p.colors!, ...more] } : p;
        })
      : inList;
  const products = productsFor(bill);

  // The same sum the server saves, so the total on screen is the one on the return.
  const counted = lines
    .map((l) => ({
      productId: l.kind === "stock" ? l.productId : null,
      description: l.kind === "custom" ? l.description : null,
      name: l.kind === "custom" ? l.description.trim() : (products.find((p) => p.id === l.productId)?.name ?? ""),
      qtyMilli: toMilli(l.qty || 0) || 0,
      ratePaisa: Math.round((Number(l.rateRs) || 0) * 100),
    }))
    .filter((l) => l.name && l.qtyMilli > 0 && l.ratePaisa >= 0);
  const typedPaisa = counted.reduce((s, l) => s + lineAmount(l.qtyMilli, l.ratePaisa), 0);
  const settled = bill ? settleReturn(bill.credit, counted) : null;
  const tooMuch = settled && "error" in settled ? settled.error : null;
  const totalPaisa = settled && "totalPaisa" in settled ? settled.totalPaisa : typedPaisa;

  // What a bill charged for these goods, as text for the rate box ("" = unknown).
  const soldRate = (from: ReturnBill | undefined, l: Line) => String(from?.rates[lineKey(l)] ?? "");
  // Put it in the box, unless a rate was typed by hand. Another product's rate must not stay.
  const fillRate = (l: Line, before: string, after: string) => (!l.rateRs || l.rateRs === before ? after : l.rateRs);
  // What the chosen bill has of these goods, when one rate doesn't say it all.
  const onBill = (l: Line) => {
    const goods = bill?.credit.goods[lineKey(l)];
    if (!goods || (goods.sold.length < 2 && !goods.samplesMilli)) return null;
    const qty = (milli: number) => formatQty(milli);
    return [
      ...goods.sold.map((s) => `${qty(s.qtyMilli)} at ${formatPKR(Math.floor((s.chargedPaisa * 1000) / s.qtyMilli))}`),
      ...(goods.samplesMilli ? [`${qty(goods.samplesMilli)} free sample${goods.samplesMilli === 1000 ? "" : "s"} (type rate 0 for these)`] : []),
    ].join(", ");
  };

  // A line keeps its product and color only while they can still be picked.
  function pickable(l: Line, from: ReturnBill | undefined): Line {
    if (!l.productId) return l;
    const p = productsFor(from).find((x) => x.id === l.productId);
    if (!p) return { ...l, productId: "", colorId: "" };
    return l.colorId && !p.colors?.some((c) => c.id === l.colorId) ? { ...l, colorId: "" } : l;
  }

  function updateLine(i: number, patch: Partial<Line>) {
    setMoreThanSold(null);
    setLines((prev) => prev.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  }

  function submit(confirmMoreThanSold = false) {
    setError(null);
    setMoreThanSold(null);
    const items = lines
      .filter((l) => (l.kind === "stock" ? l.productId : l.description.trim()) && Number(l.qty) > 0)
      .map((l) =>
        l.kind === "stock"
          ? { productId: l.productId, colorId: l.colorId || undefined, qty: Number(l.qty), rateRs: Number(l.rateRs) || 0 }
          : { description: l.description.trim(), unitId: l.unitId, qty: Number(l.qty), rateRs: Number(l.rateRs) || 0, costRs: l.costRs.trim() === "" ? undefined : Number(l.costRs) }
      );
    if (items.length === 0) {
      setError("Add at least one line with a product (or custom item name) and quantity.");
      return;
    }
    const noColor = lines.find(
      (l) => l.kind === "stock" && l.productId && !l.colorId && (products.find((p) => p.id === l.productId)?.colors?.length ?? 0) > 0
    );
    if (noColor) {
      setError(`Pick a color for ${products.find((p) => p.id === noColor.productId)?.name}.`);
      return;
    }
    startTransition(async () => {
      const res = await createReturn({ customerId, invoiceId: invoiceId || undefined, refundMethod, reason, locationId, items, confirmMoreThanSold });
      if (res.ok) router.push("/returns");
      else if (res.moreThanSold) setMoreThanSold(res.moreThanSold);
      else setError(res.error ?? "Could not save the return.");
    });
  }

  return (
    <div className="space-y-6">
      <Panel pad>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <div>
            <Label htmlFor="cust">Customer returning goods</Label>
            <Select
              id="cust"
              value={customerId}
              onChange={(e) => {
                setCustomerId(e.target.value);
                setInvoiceId("");
                setLines((prev) => prev.map((l) => pickable(l, undefined)));
                setMoreThanSold(null);
              }}
            >
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.isCash ? "Cash Sale (walk-in)" : c.name}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="refund">How to settle it</Label>
            <Select
              id="refund"
              value={refundMethod}
              onChange={(e) => setRefundMethod(e.target.value as typeof refundMethod)}
            >
              {!walkIn && <option value="CREDIT_TO_ACCOUNT">Credit to their account (reduces udhaar)</option>}
              <option value="CASH_REFUND">Cash refund (money paid back)</option>
            </Select>
          </div>
        </div>
        <div className="mt-4">
          <Label htmlFor="return-bill">Which bill are the goods from?</Label>
          <Select
            id="return-bill"
            value={invoiceId}
            disabled={!billChoices}
            onChange={(e) => {
              const next = billChoices?.find((b) => b.id === e.target.value);
              setLines((prev) =>
                prev.map((l) => ({ ...pickable(l, next), rateRs: next ? fillRate(l, soldRate(bill, l), soldRate(next, l)) : l.rateRs }))
              );
              setInvoiceId(e.target.value);
              setMoreThanSold(null);
            }}
          >
            <option value="">{billChoices ? "Not sure / not on a bill here" : "Loading bills…"}</option>
            {billChoices?.map((b) => (
              <option key={b.id} value={b.id}>
                {b.label}
              </option>
            ))}
          </Select>
        </div>
        <div className={`mt-4 grid grid-cols-1 gap-5 ${locations.length > 1 ? "sm:grid-cols-2" : ""}`}>
          <div>
            <Label htmlFor="reason">Reason (optional)</Label>
            <Input id="reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Damaged, wrong item…" />
          </div>
          {locations.length > 1 && (
            <div>
              <Label htmlFor="return-into">Goods go back into</Label>
              <Select id="return-into" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
                {locations.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>
      </Panel>

      <Panel pad>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-semibold text-ink">Returned items</h2>
          <div className="flex gap-2">
            <Button type="button" variant="secondary" onClick={() => setLines((p) => [...p, { ...emptyLine }])} className="px-3 py-1.5">
              + Add line
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setLines((p) => [...p, { ...emptyLine, kind: "custom" }])}
              className="px-3 py-1.5"
            >
              + Custom item
            </Button>
          </div>
        </div>

        <div className="space-y-3">
          {lines.map((l, i) => {
            const unit: Unit | null =
              l.kind === "custom"
                ? (units.find((u) => u.id === l.unitId) ?? PIECE)
                : (products.find((p) => p.id === l.productId)?.unit ?? null);
            return (
            <div key={i} className="space-y-2">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_100px_110px_120px_auto] sm:items-center">
              {l.kind === "stock" ? (
                <ProductPicker
                  products={products}
                  value={l.productId}
                  onChange={(id) => {
                    const colors = products.find((p) => p.id === id)?.colors ?? [];
                    updateLine(i, {
                      productId: id,
                      colorId: colors.length === 1 ? colors[0].id : "",
                      rateRs: fillRate(l, soldRate(bill, l), soldRate(bill, { ...l, productId: id })),
                    });
                  }}
                />
              ) : (
                <Input
                  placeholder="Custom item name (not from stock)"
                  aria-label="Custom item name"
                  maxLength={120}
                  value={l.description}
                  onChange={(e) =>
                    updateLine(i, {
                      description: e.target.value,
                      rateRs: fillRate(l, soldRate(bill, l), soldRate(bill, { ...l, description: e.target.value })),
                    })
                  }
                />
              )}
              {l.kind === "custom" ? (
                <Select value={l.unitId} onChange={(e) => updateLine(i, { unitId: e.target.value })} aria-label="Unit">
                  {units.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
                </Select>
              ) : (
                <span className="text-[13px] text-ink-muted">{unit?.name ?? ""}</span>
              )}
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
                placeholder={unit ? `Rate/${unit.short} Rs` : "Rate Rs"}
                aria-label={unit ? `Rate per ${unit.name.toLowerCase()} in rupees` : "Rate in rupees"}
                value={l.rateRs}
                onChange={(e) => updateLine(i, { rateRs: e.target.value })}
              />
              <Button
                type="button"
                variant="secondary"
                onClick={() => setLines((p) => (p.length === 1 ? p : p.filter((_, x) => x !== i)))}
                className="px-3 py-2"
                disabled={lines.length === 1}
              >
                ✕
              </Button>
            </div>
              {onBill(l) && <p className="text-[13px] text-ink-muted">On this bill: {onBill(l)}</p>}
              {l.kind === "custom" && (
                <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink-muted">
                  <label htmlFor={`cost-${i}`}>What it cost you per {unit?.short ?? "pcs"} (optional)</label>
                  <Input
                    id={`cost-${i}`}
                    type="number"
                    min={0}
                    step="0.01"
                    placeholder="Cost Rs"
                    className="w-32"
                    value={l.costRs}
                    onChange={(e) => updateLine(i, { costRs: e.target.value })}
                  />
                  <span>Blank uses the cost on their bill, when the name matches.</span>
                </div>
              )}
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

        <div className="mt-4 flex justify-between border-t border-line pt-4 text-base">
          <span className="font-medium text-ink-muted">Credit total</span>
          <span className="font-semibold text-ink">{formatPKR(totalPaisa)}</span>
        </div>
        {tooMuch ? (
          <p className="mt-1 text-right text-[13px] text-bad">{tooMuch}</p>
        ) : (
          totalPaisa !== typedPaisa && (
            <p className="mt-1 text-right text-[13px] text-ink-muted">
              Quantity × rate comes to {formatPKR(typedPaisa)}. The total above is what the bill charged for these goods.
            </p>
          )
        )}
      </Panel>

      {error && <p className="text-[13px] text-bad">{error}</p>}
      {moreThanSold && (
        <Panel className="border-warn/30 bg-warn-soft p-4">
          <p className="text-[15px] text-ink">{moreThanSold}</p>
          <Button type="button" variant="danger" className="mt-3" disabled={pending} onClick={() => submit(true)}>
            {pending ? "Saving…" : "Save anyway"}
          </Button>
        </Panel>
      )}

      <StickyActionBar>
        <TotalReadout label="Credit total" value={formatPKR(totalPaisa)} />
        <div className="flex gap-2.5">
          <Button type="button" variant="secondary" onClick={() => router.push("/returns")}>
            Cancel
          </Button>
          <Button type="button" onClick={() => submit()} disabled={pending}>
            {pending ? "Saving…" : "Save return"}
          </Button>
        </div>
      </StickyActionBar>
    </div>
  );
}
