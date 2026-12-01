// Opening stock per location on the New product form (client C, 2026-12-01:
// "50 in the shop and 500 in the warehouse"). Safe to import from client code.
//
// One input per color (or "none") per location, named by openingField(). The form
// writes these names and the server reads them back with readOpenings(), so the
// two can't drift apart. With a single location the form shows one box per color,
// exactly as before — it is just named for Shop.

/** Field name for opening stock of one color (null = no colors) in one location. */
export const openingField = (colorId: string | null, locationId: string) => `opening_${colorId ?? "none"}@${locationId}`;

export type OpeningText = { colorId: string | null; locationId: string; text: string };

/**
 * Every non-blank opening-stock box, for the product's colors (or none) and the
 * shop's locations. Boxes for colors or locations not in these lists are ignored,
 * so a stale form can't put stock somewhere that no longer exists.
 */
export function readOpenings(get: (name: string) => string | null | undefined, colorIds: string[], locationIds: string[]): OpeningText[] {
  const colors: (string | null)[] = colorIds.length ? colorIds : [null];
  const out: OpeningText[] = [];
  for (const colorId of colors) {
    for (const locationId of locationIds) {
      const text = String(get(openingField(colorId, locationId)) ?? "").trim();
      if (text) out.push({ colorId, locationId, text });
    }
  }
  return out;
}
