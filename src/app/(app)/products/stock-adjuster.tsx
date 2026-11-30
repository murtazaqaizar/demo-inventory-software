"use client";

import { useActionState } from "react";
import { recordMovement, type ActionResult } from "./actions";
import { Button, Input, Select } from "@/components/ui";
import { qtyStep, unitShort, type Unit } from "@/lib/qty";
import { SHOP_LOCATION_ID, type LocationRef } from "@/lib/locations";

// One control for the three hand-entered stock movements (feature 6, 18 + adjust).
// colorId: which color variant the movement is for (products with colors only).
// locations: with two or more, a small "where" choice appears (client C).
export function StockAdjuster({
  productId,
  colorId,
  unit,
  locations = [],
  defaultLocationId,
}: {
  productId: string;
  colorId?: string;
  unit: Unit;
  locations?: LocationRef[];
  /** Pre-picked location — the products page passes its location filter. */
  defaultLocationId?: string;
}) {
  const [state, formAction, pending] = useActionState(
    async (_prev: ActionResult, fd: FormData) => recordMovement(fd),
    { ok: false }
  );

  return (
    <form action={formAction} className="flex items-center gap-1">
      <input type="hidden" name="productId" value={productId} />
      {colorId && <input type="hidden" name="colorId" value={colorId} />}
      <Select name="kind" defaultValue="RETURN_IN" className="w-28" aria-label="Movement type">
        <option value="RETURN_IN">Return in</option>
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
      {state.error && <span className="text-[13px] text-bad">{state.error}</span>}
    </form>
  );
}
