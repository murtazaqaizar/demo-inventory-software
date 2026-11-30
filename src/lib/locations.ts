// Stock locations — Shop, Warehouse, Godown 2… (client C, 2026-11-30).
// Safe to import from client code (no database imports), like variants.ts.
//
// Stock is the sum of movements, and every movement names a location, so stock in
// a location is just the sum of that location's movements. Totals per product (or
// per product + color) are unchanged: they add up all locations.

/** The first location, created by migration 20. Everything from before locations is here. */
export const SHOP_LOCATION_ID = "loc_shop";

export type LocationRef = { id: string; name: string };

/** Map key for stock in one place: product + color ("" = no color) + location. */
export const locStockKey = (productId: string, colorId: string | null | undefined, locationId: string) =>
  `${productId}|${colorId ?? ""}|${locationId}`;
