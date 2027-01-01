// Bulk product import — the CHECKING logic (client C, 2026-11-30).
//
// Pure function: sheet rows + a snapshot of what the shop already has in, a plan
// out. It never touches the database, so:
//   - scripts/verify-product-import.mts tests every rule with made-up sheets, fast;
//   - the server action (step 5) loads the real snapshot and calls this same code
//     both for the preview and again right before writing, so the browser can
//     never talk it into saving something the rules refuse.
//
// Sheet shape: one row per product, or ONE ROW PER COLOR for products that come in
// colors. Rows with the same category + brand + model + size + variant are the
// same product and are combined; each row then gives one color's opening stock.
//
// What gets created automatically: categories, brands and colors that don't exist
// yet. What does NOT: units — a unit needs a short label and a "decimals allowed"
// setting that a sheet cell like "Meter" can't tell us, and guessing wrong would
// miscount stock. Unknown units are an error listing the shop's units.

import { qtyError, toMilli, type Unit } from "@/lib/qty";
import { rupeesToPaisa } from "@/lib/money";
import { SHOP_LOCATION_ID } from "@/lib/locations";

// ---------------------------------------------------------------------------
// Input / output types
// ---------------------------------------------------------------------------

/** One sheet row: its Excel row number (for messages) and its cells as text. */
export type SheetRow = { line: number; cells: string[] };
export type Sheet = { headers: string[]; rows: SheetRow[] };

/** What the shop already has — loaded by the server, passed in. */
export type Catalog = {
  units: (Unit & { id: string })[];
  categories: { id: string; name: string; unitId: string }[];
  brands: { id: string; name: string }[];
  colors: { id: string; name: string }[];
  /** Stock locations (client C). Never created by an import — like units. */
  locations: { id: string; name: string }[];
  /** Active products, to spot rows that already exist. */
  products: {
    code: string;
    categoryId: string | null;
    brandId: string | null;
    model: string | null;
    size: string | null;
    variant: string | null;
  }[];
};

/** Points at something that exists (id) or will be created by this import (name). */
export type Ref = { id: string } | { create: string };

export type PlannedProduct = {
  lines: number[]; // sheet rows this product came from
  category: Ref;
  brand: Ref | null;
  model: string | null;
  size: string | null;
  variant: string | null;
  specification: string | null;
  costPaisa: number;
  minStockMilli: number;
  /**
   * Opening stock, one entry per sheet row: per color (null = no colors) and per
   * location. A color can appear in several entries — once per location.
   */
  stock: { color: Ref | null; locationId: string; openingMilli: number }[];
};

export type RowStatus = "new" | "skip" | "error";
export type RowResult = { line: number; status: RowStatus; messages: string[] };

export type ImportPlan = {
  /** Problems with the file as a whole (missing column, too many rows…). */
  fileErrors: string[];
  /** Columns we didn't recognise — ignored, shown so typos are noticed. */
  ignoredColumns: string[];
  rows: RowResult[];
  products: PlannedProduct[];
  create: {
    categories: { name: string; unitId: string }[];
    brands: string[];
    colors: { name: string; hex: string }[];
  };
  summary: {
    rows: number;
    newProducts: number;
    skippedRows: number;
    errorRows: number;
    newCategories: number;
    newBrands: number;
    newColors: number;
  };
  /** True only when there is something to import and nothing is wrong. */
  canImport: boolean;
};

export const MAX_ROWS = 5000;

// Excel silently turns sizes like "7/29" or "4/1" into dates (29 July). The file
// then holds a date and the original text is gone, so a product would quietly get
// size "2026-07-29". The sheet reader (step 6) writes date cells as this marker +
// the date, and planImport refuses them with a message saying how to fix it.
export const EXCEL_DATE_MARK = "\u0000excel-date:";
// What the "rows to fix" file shows in such a cell, so uploading it again without
// fixing it is refused too.
export const RETYPE_MARK = "(type again)";

// The largest whole number a database column holds.
const MAX_INT = 2_147_483_647;

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

export type Field =
  | "category"
  | "unit"
  | "brand"
  | "model"
  | "size"
  | "variant"
  | "color"
  | "specification"
  | "location"
  | "opening_stock"
  | "cost_rs"
  | "low_stock";

/**
 * The downloadable template's columns (client C, 2026-12-01): one row per product,
 * with a stock column for EACH of the shop's locations ("Shop stock", "Warehouse
 * stock") instead of one opening_stock column. Files using the older `location` +
 * `opening_stock` columns are still accepted.
 */
export function templateHeaders(locationNames: string[]): string[] {
  const locs = locationNames.length ? locationNames : ["Shop"];
  return [
    "category",
    "unit",
    "brand",
    "model",
    "size",
    "variant",
    "color",
    "specification",
    ...locs.map((n) => `${n} stock`),
    "cost_rs",
    "low_stock",
  ];
}

/**
 * If a header is a per-location stock column, the location it names. Accepts
 * "Warehouse stock", "Stock Warehouse", "Warehouse qty", "Warehouse opening stock"
 * — capitals and spacing don't matter.
 */
export function locationStockColumn(header: string, locationNames: string[]): string | null {
  // The template's own header, letter for letter. Checked first: normalizeHeader
  // drops Urdu letters, and "Low stock" is also the name of another field.
  const exact = locationNames.find((name) => tidy(`${name} stock`) === tidy(header));
  if (exact) return exact;
  const h = normalizeHeader(header);
  if (!h || fieldOf(header)) return null; // "stock", "opening_stock", "low_stock"… are other fields
  for (const name of locationNames) {
    const n = normalizeHeader(name);
    if ([`${n}_stock`, `stock_${n}`, `${n}_qty`, `${n}_opening_stock`, `opening_stock_${n}`].includes(h)) return name;
  }
  return null;
}

/** A header that looks like a stock column ("… stock", "stock …", "… qty") but isn't a known field. */
const looksLikeStockColumn = (header: string) => {
  const h = normalizeHeader(header);
  return !fieldOf(header) && (h.endsWith("_stock") || h.startsWith("stock_") || h.endsWith("_qty"));
};

// Header text is normalised first ("Cost (Rs)" → "cost_rs", "Opening Stock" →
// "opening_stock"), then looked up here, so people's own spellings still work.
const HEADER_ALIASES: Record<string, Field> = {
  category: "category",
  product: "category",
  product_category: "category",
  unit: "unit",
  brand: "brand",
  make: "brand",
  model: "model",
  model_name: "model",
  model_no: "model",
  size: "size",
  variant: "variant",
  color: "color",
  colour: "color",
  specification: "specification",
  specifications: "specification",
  spec: "specification",
  specs: "specification",
  location: "location",
  stock_location: "location",
  store: "location",
  godown: "location",
  opening_stock: "opening_stock",
  stock: "opening_stock",
  qty: "opening_stock",
  quantity: "opening_stock",
  cost_rs: "cost_rs",
  cost: "cost_rs",
  cost_price: "cost_rs",
  purchase_price: "cost_rs",
  low_stock: "low_stock",
  min_stock: "low_stock",
  minimum_stock: "low_stock",
  reorder_level: "low_stock",
};

export function normalizeHeader(h: string): string {
  return h
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** Which field a column header means, or null if we don't recognise it. */
export function fieldOf(header: string): Field | null {
  return HEADER_ALIASES[normalizeHeader(header)] ?? null;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const tidy = (s: string | undefined) => (s ?? "").trim().replace(/\s+/g, " ");
const orNull = (s: string) => (s ? s : null);
const lower = (s: string | null | undefined) => (s ?? "").toLowerCase();

/** "" → null (not given); "1,200" → 1200; "abc" → NaN. A leading "Rs" is allowed. */
function parseNumber(raw: string): number | null {
  const s = raw.replace(/,/g, "").replace(/^rs\.?\s*/i, "").trim();
  if (!s) return null;
  return Number(s);
}

const LIMITS = { category: 40, brand: 40, color: 40, model: 60, specification: 200 } as const;

// Swatches for colors the sheet introduces. Common names get their real color;
// anything else gets neutral grey (the same default as the Add color form) and
// the owner can change it on /categories.
const NAMED_HEX: Record<string, string> = {
  black: "#111827",
  white: "#f9fafb",
  red: "#dc2626",
  blue: "#2563eb",
  green: "#16a34a",
  yellow: "#eab308",
  orange: "#ea580c",
  grey: "#6b7280",
  gray: "#6b7280",
  silver: "#c0c0c0",
  gold: "#d4a017",
  golden: "#d4a017",
  brown: "#92400e",
  pink: "#db2777",
  purple: "#7c3aed",
  maroon: "#7f1d1d",
  navy: "#1e3a8a",
  "dark blue": "#1e3a8a",
  "light blue": "#7dd3fc",
  "sky blue": "#38bdf8",
  cream: "#fef3c7",
  beige: "#e7d8b5",
  copper: "#b87333",
};
const FALLBACK_HEX = "#9ca3af";
export const swatchFor = (name: string) => NAMED_HEX[name.toLowerCase()] ?? FALLBACK_HEX;

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

type ParsedRow = {
  line: number;
  category: string; // tidy, as written
  unitId: string; // resolved: the existing category's, or the one named for a new category
  brand: string | null;
  model: string | null;
  size: string | null;
  variant: string | null;
  color: string | null;
  specification: string | null;
  // Opening stock per location. Row mode (location + opening_stock columns): one
  // entry, locKey = that location. Column mode (a stock column per location):
  // every location with stock, locKey = "*" — the row covers all locations.
  stocks: { locationId: string; milli: number }[];
  locKey: string;
  costPaisa: number | null; // null = not given
  minStockMilli: number | null; // null = not given
};

export function planImport(sheet: Sheet, catalog: Catalog): ImportPlan {
  const fileErrors: string[] = [];
  const results = new Map<number, RowResult>();
  const fail = (line: number, msg: string) => {
    const r = results.get(line) ?? { line, status: "error" as RowStatus, messages: [] };
    r.status = "error";
    r.messages.push(msg);
    results.set(line, r);
  };

  // --- Columns -------------------------------------------------------------
  const locNames = catalog.locations.map((l) => l.name);
  const fieldAt: (Field | null)[] = sheet.headers.map((h) => (locationStockColumn(h, locNames) ? null : fieldOf(h)));
  // Per-location stock columns (client C): column index → location id.
  const locIdByName = new Map(catalog.locations.map((l) => [l.name, l.id]));
  const locColumns = new Map<number, string>();
  sheet.headers.forEach((h, i) => {
    if (fieldAt[i]) return;
    const name = locationStockColumn(h, locNames);
    if (name) {
      const id = locIdByName.get(name)!;
      if ([...locColumns.values()].includes(id)) fileErrors.push(`Two columns are stock for ${name} ("${tidy(h)}" is the second). Remove one.`);
      locColumns.set(i, id);
    } else if (looksLikeStockColumn(h)) {
      // Ignoring it would silently lose that stock — a typo like "Warehous stock".
      fileErrors.push(`Column "${tidy(h)}" looks like stock for a location, but there is no such location. Locations: ${locNames.join(", ")} — rename the column, or add the location on Categories first.`);
    }
  });
  const ignoredColumns = sheet.headers.filter((h, i) => tidy(h) && fieldAt[i] === null && !locColumns.has(i) && !looksLikeStockColumn(h)).map(tidy);
  const seenFields = new Set<Field>();
  sheet.headers.forEach((h, i) => {
    const f = fieldAt[i];
    if (!f) return;
    if (seenFields.has(f)) fileErrors.push(`Two columns mean "${f}" ("${tidy(h)}" is the second). Remove one.`);
    seenFields.add(f);
  });
  if (!seenFields.has("category")) fileErrors.push('The sheet needs a "category" column — it is the product\'s name.');
  const columnMode = locColumns.size > 0;
  if (columnMode && (seenFields.has("opening_stock") || seenFields.has("location"))) {
    fileErrors.push(
      'Use either a stock column per location ("Shop stock", "Warehouse stock") or the "location" + "opening_stock" columns — not both in one file.'
    );
  }

  // Rows with every cell blank are ignored (Excel often keeps empty rows).
  const dataRows = sheet.rows.filter((r) => r.cells.some((c) => tidy(c)));
  if (dataRows.length === 0) fileErrors.push("The sheet has no product rows.");
  if (dataRows.length > MAX_ROWS) fileErrors.push(`The sheet has ${dataRows.length} rows; split it into files of at most ${MAX_ROWS}.`);

  const empty = emptyPlan(fileErrors, ignoredColumns, dataRows.length);
  if (fileErrors.length) return empty;

  // A cell's text. Date cells (EXCEL_DATE_MARK) read as blank here; pass 1 reports
  // them as errors first, so a blanked date can never slip through as valid.
  const cell = (r: SheetRow, f: Field) => {
    const i = fieldAt.indexOf(f);
    const v = i === -1 ? "" : (r.cells[i] ?? "");
    return v.startsWith(EXCEL_DATE_MARK) ? "" : tidy(v);
  };

  // --- Lookups (case-insensitive) -----------------------------------------
  const unitsByWord = new Map<string, Unit & { id: string }>();
  for (const u of catalog.units) {
    unitsByWord.set(lower(u.name), u);
    unitsByWord.set(lower(u.short), u);
  }
  const unitById = new Map(catalog.units.map((u) => [u.id, u]));
  const unitList = catalog.units.map((u) => `${u.name} (${u.short})`).join(", ");
  const categoryByName = new Map(catalog.categories.map((c) => [lower(c.name), c]));
  const brandByName = new Map(catalog.brands.map((b) => [lower(b.name), b]));
  const colorByName = new Map(catalog.colors.map((c) => [lower(c.name), c]));
  const locationByName = new Map(catalog.locations.map((l) => [lower(l.name), l]));
  const locationName = new Map(catalog.locations.map((l) => [l.id, l.name]));
  const locationList = catalog.locations.map((l) => l.name).join(", ");

  // New categories: the first row naming one decides its unit; later rows must agree.
  const newCategories = new Map<string, { name: string; unitId: string; line: number }>();

  // --- Pass 1: each row on its own ----------------------------------------
  const parsed: ParsedRow[] = [];
  for (const r of dataRows) {
    const line = r.line;
    const errs: string[] = [];

    r.cells.forEach((v, i) => {
      if (tidy(v).startsWith(RETYPE_MARK)) errs.push(`"${tidy(sheet.headers[i])}" still has to be typed again.`);
      if (fieldAt[i] && (v ?? "").startsWith(EXCEL_DATE_MARK)) {
        const date = v.slice(EXCEL_DATE_MARK.length);
        errs.push(
          `"${tidy(sheet.headers[i])}" was turned into a date (${date}) by Excel. Format that column as Text, type the value again, and re-upload.`
        );
      }
    });

    const category = cell(r, "category");
    const unitText = cell(r, "unit");
    const brand = cell(r, "brand");
    const color = cell(r, "color");
    const model = cell(r, "model");
    const specification = cell(r, "specification");

    if (!category) errs.push("Category is missing — it is the product's name.");
    for (const [f, v] of [
      ["category", category],
      ["brand", brand],
      ["color", color],
      ["model", model],
      ["specification", specification],
    ] as const) {
      if (v.length > LIMITS[f]) errs.push(`${f[0].toUpperCase() + f.slice(1)} is too long (max ${LIMITS[f]} characters).`);
    }

    // Unit: an existing category already has one; a new category must name one.
    let unitId: string | null = null;
    const named = unitText ? unitsByWord.get(lower(unitText)) : undefined;
    if (unitText && !named) errs.push(`Unknown unit "${unitText}". Use one of: ${unitList} — or add it on Categories first.`);
    const existingCat = category ? categoryByName.get(lower(category)) : undefined;
    if (existingCat) {
      unitId = existingCat.unitId;
      if (named && named.id !== existingCat.unitId) {
        const has = unitById.get(existingCat.unitId);
        errs.push(`${existingCat.name} is counted in ${has?.name ?? "another unit"} (${has?.short ?? "?"}), but this row says ${named.name}.`);
      }
    } else if (category) {
      const earlier = newCategories.get(lower(category));
      if (earlier) {
        unitId = earlier.unitId;
        if (named && named.id !== earlier.unitId) {
          errs.push(`Row ${earlier.line} made ${earlier.name} a ${unitById.get(earlier.unitId)?.name} category; this row says ${named.name}.`);
        }
      } else if (named) {
        unitId = named.id;
        newCategories.set(lower(category), { name: category, unitId: named.id, line });
      } else if (!unitText) {
        errs.push(`${category} is a new category, so give its unit (${unitList}).`);
      }
    }
    const unit = unitId ? unitById.get(unitId) : undefined;

    // Location: blank = Shop. Never created by an import — a typo ("Warehous")
    // must not quietly become a new place to keep stock.
    const locationText = cell(r, "location");
    let locationId: string = SHOP_LOCATION_ID;
    if (locationText) {
      const loc = locationByName.get(lower(locationText));
      if (loc) locationId = loc.id;
      else errs.push(`Unknown location "${locationText}". Use one of: ${locationList} — or add it on Categories first.`);
    }

    // Numbers.
    const opening = parseNumber(cell(r, "opening_stock"));
    const cost = parseNumber(cell(r, "cost_rs"));
    const low = parseNumber(cell(r, "low_stock"));
    let openingMilli = 0;
    let minStockMilli: number | null = null;
    let costPaisa: number | null = null;
    // A quantity in the category's unit → thousandths; null when blank or invalid
    // (invalid ones add an error).
    const qtyCheck = (label: string, n: number | null): number | null => {
      if (n === null) return null;
      let problem: string | null = null;
      if (!Number.isFinite(n)) problem = `${label} is not a number.`;
      else if (n < 0) problem = `${label} can't be negative.`;
      else if (unit) {
        const e = qtyError(toMilli(n), unit, { allowZero: true });
        if (e) problem = `${label}: ${e}.`;
        else if (toMilli(n) > MAX_INT) problem = `${label} is too large (the most is ${Math.floor(MAX_INT / 1000).toLocaleString("en-US")}).`;
      }
      if (problem) {
        errs.push(problem);
        return null;
      }
      return toMilli(n);
    };
    openingMilli = qtyCheck("Opening stock", opening) ?? 0;
    minStockMilli = qtyCheck("Low-stock level", low);

    // Opening stock per location.
    let stocks: { locationId: string; milli: number }[] = [{ locationId, milli: openingMilli }];
    if (columnMode) {
      stocks = [];
      for (const [i, locId] of locColumns) {
        const raw = r.cells[i] ?? "";
        const n = parseNumber(raw.startsWith(EXCEL_DATE_MARK) ? "x" : tidy(raw));
        const milli = qtyCheck(`${locationName.get(locId) ?? "Location"} stock`, n);
        if (milli) stocks.push({ locationId: locId, milli });
      }
      // No stock anywhere still needs one entry: it carries the color link.
      if (stocks.length === 0) stocks.push({ locationId: SHOP_LOCATION_ID, milli: 0 });
    }
    if (cost !== null) {
      if (!Number.isFinite(cost)) errs.push("Cost is not a number.");
      else if (cost < 0) errs.push("Cost can't be negative.");
      else if (rupeesToPaisa(cost) > MAX_INT) errs.push(`Cost is too large (the most is Rs ${Math.floor(MAX_INT / 100).toLocaleString("en-US")}).`);
      else costPaisa = rupeesToPaisa(cost);
    }

    for (const e of errs) fail(line, e);
    if (errs.length === 0 && unitId) {
      parsed.push({
        line,
        category,
        unitId,
        brand: orNull(brand),
        model: orNull(model),
        size: orNull(cell(r, "size")),
        variant: orNull(cell(r, "variant")),
        color: orNull(color),
        specification: orNull(specification),
        stocks,
        locKey: columnMode ? "*" : locationId,
        costPaisa,
        minStockMilli,
      });
    }
  }

  // --- Pass 2: group rows into products ------------------------------------
  // Same category + brand + model + size + variant (ignoring case) = same product,
  // matching the duplicate rule on the product form.
  const keyOf = (category: string, brand: string | null, model: string | null, size: string | null, variant: string | null) =>
    [category, brand, model, size, variant].map(lower).join("\u0001");

  const groups = new Map<string, ParsedRow[]>();
  for (const p of parsed) {
    const k = keyOf(p.category, p.brand, p.model, p.size, p.variant);
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }

  // Existing products, keyed the same way (by name, so they compare with the sheet).
  const catName = new Map(catalog.categories.map((c) => [c.id, c.name]));
  const brandName = new Map(catalog.brands.map((b) => [b.id, b.name]));
  const existing = new Map<string, string>();
  for (const p of catalog.products) {
    if (!p.categoryId) continue;
    const k = keyOf(catName.get(p.categoryId) ?? "", p.brandId ? (brandName.get(p.brandId) ?? "") : null, p.model, p.size, p.variant);
    existing.set(k, p.code);
  }

  const products: PlannedProduct[] = [];
  const brandsToCreate = new Map<string, string>(); // lower → as first written
  const colorsToCreate = new Map<string, string>();

  for (const [k, rows] of groups) {
    const first = rows[0];
    const lines = rows.map((r) => r.line);

    // Already in the shop: skip every row of it (never overwrite).
    const code = existing.get(k);
    if (code) {
      for (const r of rows) results.set(r.line, { line: r.line, status: "skip", messages: [`Already exists as ${code} — skipped.`] });
      continue;
    }

    const errs: string[] = [];
    // Colors: all rows have one, or none do.
    const withColor = rows.filter((r) => r.color);
    if (withColor.length && withColor.length !== rows.length) {
      errs.push("Some rows of this product have a color and some don't. Give every row a color, or none.");
    }
    // Row mode: each row is one (color, location) of the product — the same pair
    // twice is a repeat; different locations are fine (Shop row + Warehouse row).
    // Column mode: a row already covers every location, so the same color twice
    // is a repeat.
    const seen = new Map<string, number>();
    for (const r of rows) {
      const k = `${lower(r.color)}\u0001${r.locKey}`;
      const before = seen.get(k);
      if (before === undefined) {
        seen.set(k, r.line);
        continue;
      }
      const where = r.locKey === "*" ? "" : ` in ${locationName.get(r.locKey) ?? "Shop"}`;
      errs.push(
        r.color
          ? `Color ${r.color} appears twice for this product${where} (rows ${before} and ${r.line}).`
          : `The same product appears twice${where} (rows ${before} and ${r.line}). Give each row a different color${columnMode ? "" : " or location"}, or remove the repeat.`
      );
    }
    // Product-wide values may be left blank on extra rows, but must not disagree.
    const agree = <T>(label: string, pick: (r: ParsedRow) => T | null): T | null => {
      const given = rows.filter((r) => pick(r) !== null);
      if (given.some((r) => pick(r) !== pick(given[0]))) {
        errs.push(`${label} differs between rows ${given.map((r) => r.line).join(", ")} of the same product.`);
      }
      return given.length ? pick(given[0]) : null;
    };
    const costPaisa = agree("Cost", (r) => r.costPaisa) ?? 0;
    const minStockMilli = agree("Low-stock level", (r) => r.minStockMilli) ?? 0;
    const specification = agree("Specification", (r) => r.specification);

    if (errs.length) {
      for (const r of rows) for (const e of errs) fail(r.line, e);
      continue;
    }

    // Resolve references, noting what this import has to create.
    const cat = categoryByName.get(lower(first.category));
    const category: Ref = cat ? { id: cat.id } : { create: newCategories.get(lower(first.category))!.name };
    let brand: Ref | null = null;
    if (first.brand) {
      const b = brandByName.get(lower(first.brand));
      if (b) brand = { id: b.id };
      else {
        if (!brandsToCreate.has(lower(first.brand))) brandsToCreate.set(lower(first.brand), first.brand);
        brand = { create: brandsToCreate.get(lower(first.brand))! };
      }
    }
    const colorRef = (name: string): Ref => {
      const c = colorByName.get(lower(name));
      if (c) return { id: c.id };
      if (!colorsToCreate.has(lower(name))) colorsToCreate.set(lower(name), name);
      return { create: colorsToCreate.get(lower(name))! };
    };

    products.push({
      lines,
      category,
      brand,
      model: first.model,
      size: first.size,
      variant: first.variant,
      specification,
      costPaisa,
      minStockMilli,
      stock: rows.flatMap((r) => {
        const color = r.color ? colorRef(r.color) : null;
        return r.stocks.map((s) => ({ color, locationId: s.locationId, openingMilli: s.milli }));
      }),
    });
    for (const r of rows) results.set(r.line, { line: r.line, status: "new", messages: [] });
  }

  // A brand/color is only created if a product that will actually be imported uses
  // it — new categories likewise.
  const usedNewCategories = new Set(products.flatMap((p) => ("create" in p.category ? [lower(p.category.create)] : [])));
  const rowResults = dataRows.map((r) => results.get(r.line)!).filter(Boolean);
  const errorRows = rowResults.filter((r) => r.status === "error").length;
  const skippedRows = rowResults.filter((r) => r.status === "skip").length;
  const create = {
    categories: [...newCategories.values()]
      .filter((c) => usedNewCategories.has(lower(c.name)))
      .map(({ name, unitId }) => ({ name, unitId })),
    brands: [...brandsToCreate.values()],
    colors: [...colorsToCreate.values()].map((name) => ({ name, hex: swatchFor(name) })),
  };

  return {
    fileErrors,
    ignoredColumns,
    rows: rowResults,
    products,
    create,
    summary: {
      rows: dataRows.length,
      newProducts: products.length,
      skippedRows,
      errorRows,
      newCategories: create.categories.length,
      newBrands: create.brands.length,
      newColors: create.colors.length,
    },
    canImport: errorRows === 0 && products.length > 0,
  };
}

function emptyPlan(fileErrors: string[], ignoredColumns: string[], rows: number): ImportPlan {
  return {
    fileErrors,
    ignoredColumns,
    rows: [],
    products: [],
    create: { categories: [], brands: [], colors: [] },
    summary: { rows, newProducts: 0, skippedRows: 0, errorRows: 0, newCategories: 0, newBrands: 0, newColors: 0 },
    canImport: false,
  };
}
