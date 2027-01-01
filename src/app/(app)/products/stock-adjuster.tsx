"use client";

import { useState } from "react";
import { recordMovement } from "./actions";
import { Button, Input, Select } from "@/components/ui";
import { useSaveForm } from "@/lib/use-save-form";
import { qtyStep, unitShort, type Unit } from "@/lib/qty";
import { SHOP_LOCATION_ID, type LocationRef } from "@/lib/locations";

// One control for the hand-entered stock movements (feature 6, 18, adjust, add stock).
// It starts on "Choose…": starting on "Return in" got new stock entered as returns,
// which the income statement then showed as a gain.
const HINT: Record<string, string> = {
  ADD_STOCK: "Adds stock only. Not shown in Purchases, and money and profit don't change.",
  RETURN_IN: "Only for goods a customer brings back.",
  ADJUST: "To fix a count. This changes your profit.",
};

// colorId: which color variant the movement is for (products with colors only).
// locations: with two or more, a small "where" choice appears (client C).
export function StockAdjuster({
  productId,
  colorId,
  unit,
  locations = [],
  defaultLocationId,
  takeOutOnly = false,
}: {
  productId: string;
  colorId?: string;
  unit: Unit;
  locations?: LocationRef[];
  /** Pre-picked location — the products page passes its location filter. */
  defaultLocationId?: string;
  /** Stock left in no color, or in a removed color: it can only be brought to zero. */
  takeOutOnly?: boolean;
}) {
  const [state, form, pending] = useSaveForm(recordMovement);
  const [kind, setKind] = useState("");

  return (
    // The form empties itself after a save, so the hint has to go with it.
    <form {...form} onReset={() => setKind("")}>
      <input type="hidden" name="productId" value={productId} />
      {colorId && <input type="hidden" name="colorId" value={colorId} />}
      <div className="flex items-center gap-1 max-sm:flex-wrap">
        <Select
          name="kind"
          defaultValue=""
          onChange={(e) => setKind(e.target.value)}
          className="min-w-32"
          aria-label="Movement type"
          required
        >
          <option value="" disabled>
            Choose…
          </option>
          {!takeOutOnly && <option value="ADD_STOCK">Add stock</option>}
          {!takeOutOnly && <option value="RETURN_IN">Return in</option>}
          <option value="SAMPLE_OUT">Sample out</option>
          <option value="ADJUST">Adjust ±</option>
        </Select>
        {locations.length > 1 && (
          <Select name="locationId" defaultValue={defaultLocationId ?? SHOP_LOCATION_ID} className="w-28" aria-label="Location">
            {locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </Select>
        )}
        <Input
          name="qty"
          type="number"
          step={qtyStep(unit)}
          placeholder={unitShort(unit)}
          className="w-20"
          aria-label={`Quantity in ${unitShort(unit)}`}
          required
        />
        <Button type="submit" variant="secondary" disabled={pending} className="px-3 py-2">
          {pending ? "…" : "Apply"}
        </Button>
      </div>
      {HINT[kind] && <p className="mt-1 max-w-md whitespace-normal text-[13px] text-ink-muted">{HINT[kind]}</p>}
      {state.error && <p className="mt-1 max-w-md whitespace-normal text-[13px] text-bad">{state.error}</p>}
    </form>
  );
}
