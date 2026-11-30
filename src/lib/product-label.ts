// How a product is written out, in ONE place (client C, 2026-11-30).
//
// Before this, ~10 screens each glued "name size · variant" together by hand, so
// adding brand + model would have meant editing every one of them. Now they all
// call these helpers. No database imports here on purpose: the product picker
// runs in the browser and must be able to import this file.
//
// Shape:  Grinder · Bosch GWS 600 · 4 inch · 1.0mm · Red
//         └ name ┘  └ brand model ┘ └ size ┘ └variant┘ └color┘
// Brand and model sit together ("Bosch GWS 600") because that's how people say it.
// Specification is deliberately NOT in the label: it can be long ("670W, 4 inch,
// 11000 rpm") and would crowd bill lines. Screens that have room show it separately.

export type LabelProduct = {
  name: string; // the category name (products have no name of their own)
  size?: string | null;
  variant?: string | null;
  model?: string | null;
  brand?: { name: string } | null;
};

/** Everything after the name: "Bosch GWS 600 · 4 inch · 1.0mm · Red". May be "". */
export function productDetails(p: LabelProduct, colorName?: string | null): string {
  const brandModel = [p.brand?.name, p.model].filter(Boolean).join(" ");
  return [brandModel, p.size, p.variant, colorName].filter(Boolean).join(" · ");
}

/** The full one-line label: "Grinder · Bosch GWS 600 · 4 inch · 1.0mm". */
export function productLabel(p: LabelProduct, colorName?: string | null): string {
  const details = productDetails(p, colorName);
  return details ? `${p.name} · ${details}` : p.name;
}

/** Lower-cased text a search box matches against — includes code, spec and colors. */
export function productSearchText(
  p: LabelProduct & { code?: string; specification?: string | null; colors?: { name: string }[] }
): string {
  return [p.code, productLabel(p), p.specification, ...(p.colors ?? []).map((c) => c.name)]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}
