"use client";

// New stock transfer: from → to, then product lines. The picker and the color
// dropdown show stock in the FROM location (not the total), because that's what
// can actually be moved; the server checks it again before saving.

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Label, Panel, Select, StickyActionBar } from "@/components/ui";
import { ProductPicker, type PickerProduct } from "@/components/product-picker";
import { LineColorSelect } from "@/components/line-color";
import { locStockKey, type LocationRef } from "@/lib/locations";
import { qtyStep } from "@/lib/qty";
import { saveTransfer } from "./actions";

type Line = { productId: string; colorId: string; qty: string };
const emptyLine: Line = { productId: "", colorId: "", qty: "" };
// Offered next to the real colors when some of the product's stock is in no color.
const NO_COLOR = { id: "none", name: "No color", hex: "#ffffff" };

export function TransferBuilder({
  products,
  locations,
  locStock,
}: {
  products: PickerProduct[];
  locations: LocationRef[];
  /** locStockKey(product, color, location) → thousandths in stock there. */
  locStock: Record<string, number>;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // Usually stock goes from the warehouse to the shop: default "from" to the first
  // location that isn't the first one (Shop), and "to" to Shop.
  const [from, setFrom] = useState(locations[1]?.id ?? locations[0]?.id ?? "");
  const [to, setTo] = useState(locations[0]?.id ?? "");
  const [note, setNote] = useState("");
  const [lines, setLines] = useState<Line[]>([{ ...emptyLine }]);

  // The same products, with stock figures for the FROM location.
  const atFrom: PickerProduct[] = useMemo(
    () =>
      products.map((p) => {
        const colors = p.colors ?? [];
        const colorStock = Object.fromEntries(colors.map((c) => [c.id, locStock[locStockKey(p.id, c.id, from)] ?? 0]));
        const plain = locStock[locStockKey(p.id, null, from)] ?? 0;
        const stock = Object.values(colorStock).reduce((s, q) => s + q, 0) + plain;
        return colors.length && plain > 0
          ? { ...p, stock, colors: [...colors, NO_COLOR], colorStock: { ...colorStock, [NO_COLOR.id]: plain } }
          : { ...p, stock, colorStock };
      }),
    [products, locStock, from]
  );

  const update = (i: number, patch: Partial<Line>) => setLines((prev) => prev.map((l, x) => (x === i ? { ...l, ...patch } : l)));

  function submit() {
    setError(null);
    if (from === to) return setError("Pick two different locations.");
    const items = lines.filter((l) => l.productId && Number(l.qty) > 0);
    if (items.length === 0) return setError("Add at least one product with a quantity.");
    const noColor = items.find((l) => !l.colorId && (products.find((p) => p.id === l.productId)?.colors?.length ?? 0) > 0);
    if (noColor) return setError(`Pick a color for ${products.find((p) => p.id === noColor.productId)?.name}.`);
    startTransition(async () => {
      const res = await saveTransfer({
        fromLocationId: from,
        toLocationId: to,
        note: note.trim() || undefined,
        items: items.map((l) => ({ productId: l.productId, colorId: l.colorId && l.colorId !== NO_COLOR.id ? l.colorId : undefined, qty: l.qty })),
      });
      if (res.ok) router.push(`/transfers/${res.id}`);
      else setError(res.error);
    });
  }

  const fromName = locations.find((l) => l.id === from)?.name ?? "";

  return (
    <div className="space-y-6">
      <Panel pad>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <div>
            <Label htmlFor="from">Move from</Label>
            <Select id="from" value={from} onChange={(e) => {
                setFrom(e.target.value);
                // "No color" was offered for the other location's stock.
                setLines((prev) => prev.map((l) => (l.colorId === NO_COLOR.id ? { ...l, colorId: "" } : l)));
              }}>
              {locations.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="to">To</Label>
            <Select id="to" value={to} onChange={(e) => setTo(e.target.value)}>
              {locations.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </Select>
          </div>
        </div>
        <div className="mt-4">
          <Label htmlFor="note">Note (optional)</Label>
          <Input id="note" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Restocking the counter, sent with Rafiq…" />
        </div>
      </Panel>

      <Panel pad>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-semibold text-ink">Items · stock shown is in {fromName}</h2>
          <Button type="button" variant="secondary" size="sm" onClick={() => setLines((p) => [...p, { ...emptyLine }])}>
            + Add line
          </Button>
        </div>
        <div className="space-y-3">
          {lines.map((l, i) => {
            const p = atFrom.find((x) => x.id === l.productId);
            return (
              <div key={i} className="space-y-2">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_140px_auto] sm:items-center">
                  <ProductPicker
                    products={atFrom}
                    value={l.productId}
                    onChange={(id) => {
                      const colors = products.find((x) => x.id === id)?.colors ?? [];
                      update(i, { productId: id, colorId: colors.length === 1 ? colors[0].id : "" });
                    }}
                  />
                  <Input
                    type="number"
                    min={0}
                    step={qtyStep(p?.unit)}
                    placeholder={p?.unit ? `Qty (${p.unit.short})` : "Qty"}
                    aria-label={p?.unit ? `Quantity in ${p.unit.short}` : "Quantity"}
                    value={l.qty}
                    onChange={(e) => update(i, { qty: e.target.value })}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setLines((prev) => (prev.length === 1 ? prev : prev.filter((_, x) => x !== i)))}
                    disabled={lines.length === 1}
                    aria-label="Remove line"
                  >
                    ✕
                  </Button>
                </div>
                {p && (p.colors?.length ?? 0) > 0 && (
                  <LineColorSelect product={p} value={l.colorId} onChange={(colorId) => update(i, { colorId })} />
                )}
              </div>
            );
          })}
        </div>
      </Panel>

      {error && <p className="text-[13px] text-bad">{error}</p>}

      <StickyActionBar>
        <span className="text-[15px] text-ink-muted">
          {fromName} → {locations.find((l) => l.id === to)?.name}
        </span>
        <div className="flex gap-2.5">
          <Button type="button" variant="secondary" onClick={() => router.push("/transfers")}>
            Cancel
          </Button>
          <Button type="button" onClick={submit} disabled={pending}>
            {pending ? "Saving…" : "Save transfer"}
          </Button>
        </div>
      </StickyActionBar>
    </div>
  );
}
