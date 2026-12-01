/**
 * Checks the bulk-import rules in src/lib/product-import.ts with made-up sheets.
 *
 *   npm run verify:import
 *
 * No database: planImport is a pure function, so this feeds it a fake shop
 * (catalog) and fake sheets and checks what it decides. Exits non-zero on any
 * failure.
 */
import {
  planImport,
  normalizeHeader,
  swatchFor,
  templateHeaders,
  locationStockColumn,
  EXCEL_DATE_MARK,
  type Catalog,
  type Sheet,
  type ImportPlan,
} from "../src/lib/product-import.ts";
import { openingField, readOpenings } from "../src/lib/opening-stock.ts";

let failures = 0;
let checks = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  checks++;
  if (!ok) {
    failures++;
    console.error(`FAIL ${label}${detail === undefined ? "" : `\n     ${JSON.stringify(detail)}`}`);
  }
}

// --- A small fake shop ------------------------------------------------------
const catalog: Catalog = {
  units: [
    { id: "u_pcs", name: "Piece", short: "pcs", decimals: false },
    { id: "u_m", name: "Meter", short: "m", decimals: true },
  ],
  categories: [
    { id: "c_grinder", name: "Grinder", unitId: "u_pcs" },
    { id: "c_wire", name: "Wire", unitId: "u_m" },
  ],
  brands: [{ id: "b_bosch", name: "Bosch" }],
  colors: [{ id: "k_red", name: "Red" }],
  locations: [{ id: "loc_shop", name: "Shop" }, { id: "loc_wh", name: "Warehouse" }],
  products: [
    { code: "PRD-0001", categoryId: "c_grinder", brandId: "b_bosch", model: "GWS 600", size: "4 inch", variant: null },
  ],
};

const HEAD = ["category", "unit", "brand", "model", "size", "variant", "color", "specification", "location", "opening_stock", "cost_rs", "low_stock"];
// Build a sheet from rows given as objects; line numbers start at 2 (row 1 = headers).
function sheet(rows: Record<string, string>[], headers = HEAD): Sheet {
  return {
    headers,
    rows: rows.map((r, i) => ({ line: i + 2, cells: headers.map((h) => r[h] ?? "") })),
  };
}
const row = (plan: ImportPlan, line: number) => plan.rows.find((r) => r.line === line);
const msgs = (plan: ImportPlan, line: number) => (row(plan, line)?.messages ?? []).join(" | ");

// --- 1. Happy path: new + existing categories, new brand, colors per row -----
{
  const p = planImport(
    sheet([
      { category: "Grinder", brand: "Makita", model: "9553", size: "4 inch", opening_stock: "5", cost_rs: "8,500", low_stock: "2" },
      { category: "Pipe", unit: "m", brand: "Dadex", size: "1 inch", color: "Red", opening_stock: "120.5", cost_rs: "90" },
      { category: "Pipe", unit: "Meter", brand: "dadex", size: "1 inch", color: "Maroon", opening_stock: "60" },
      { category: "Wire", brand: "Pakistan Cables", size: "7/29", specification: "Copper, 1.5mm", opening_stock: "1000" },
    ]),
    catalog
  );
  check("happy: no file errors", p.fileErrors.length === 0, p.fileErrors);
  check("happy: can import", p.canImport, p.rows);
  check("happy: 3 products (pipe rows combined)", p.products.length === 3, p.products.length);
  check("happy: one new category (Pipe)", JSON.stringify(p.create.categories) === JSON.stringify([{ name: "Pipe", unitId: "u_m" }]), p.create.categories);
  check("happy: brands Makita, Dadex, Pakistan Cables (dadex/Dadex once)", p.create.brands.join() === "Makita,Dadex,Pakistan Cables", p.create.brands);
  check("happy: one new color, Maroon with its real swatch", JSON.stringify(p.create.colors) === JSON.stringify([{ name: "Maroon", hex: "#7f1d1d" }]), p.create.colors);
  const pipe = p.products.find((x) => x.size === "1 inch")!;
  check("happy: pipe has 2 color stocks", pipe.stock.length === 2, pipe.stock);
  check("happy: pipe red = 120.5 m (120500 thousandths)", pipe.stock[0].openingMilli === 120500 && "id" in pipe.stock[0].color!, pipe.stock[0]);
  check("happy: pipe cost taken from the row that gave it", pipe.costPaisa === 9000, pipe.costPaisa);
  const grinder = p.products.find((x) => x.model === "9553")!;
  check("happy: '8,500' → Rs 8500", grinder.costPaisa === 850000, grinder.costPaisa);
  check("happy: low stock 2 pcs", grinder.minStockMilli === 2000, grinder.minStockMilli);
  check("happy: no-color product has one colorless stock entry", grinder.stock.length === 1 && grinder.stock[0].color === null, grinder.stock);
  check("happy: existing category referenced by id", "id" in grinder.category && grinder.category.id === "c_grinder", grinder.category);
  const wire = p.products.find((x) => x.size === "7/29")!;
  check("happy: spec kept", wire.specification === "Copper, 1.5mm", wire.specification);
  check("happy: summary", p.summary.newProducts === 3 && p.summary.errorRows === 0 && p.summary.rows === 4, p.summary);
}

// --- 2. Headers people actually write ---------------------------------------
{
  check("header: 'Cost (Rs)' → cost_rs", normalizeHeader("Cost (Rs)") === "cost_rs");
  check("header: ' Opening Stock ' → opening_stock", normalizeHeader(" Opening Stock ") === "opening_stock");
  const p = planImport(
    sheet([{ Category: "Grinder", Colour: "Red", "Opening Stock": "3", "Cost (Rs)": "100", Remarks: "x" }], ["Category", "Colour", "Opening Stock", "Cost (Rs)", "Remarks"]),
    catalog
  );
  check("header: aliases understood", p.canImport && p.products[0].costPaisa === 10000 && p.products[0].stock[0].openingMilli === 3000, p);
  check("header: unknown column reported, not fatal", p.ignoredColumns.join() === "Remarks", p.ignoredColumns);
}

// --- 3. File-level problems -------------------------------------------------
{
  const noCat = planImport(sheet([{ brand: "Bosch" }], ["brand"]), catalog);
  check("file: missing category column", noCat.fileErrors.some((e) => e.includes('"category" column')) && !noCat.canImport, noCat.fileErrors);
  const blank = planImport(sheet([{}, {}]), catalog);
  check("file: only blank rows → no product rows", blank.fileErrors.some((e) => e.includes("no product rows")), blank.fileErrors);
  const twice = planImport(sheet([{ category: "Grinder" }], ["category", "Product"]), catalog);
  check("file: two columns meaning category", twice.fileErrors.some((e) => e.includes("Two columns")), twice.fileErrors);
}

// --- 4. Blank rows are skipped but line numbers stay true --------------------
{
  const p = planImport(sheet([{ category: "Grinder", size: "5 inch" }, {}, { category: "", brand: "Bosch" }]), catalog);
  check("blank: blank row ignored", p.summary.rows === 2, p.summary);
  check("blank: error reported on Excel row 4", msgs(p, 4).includes("Category is missing"), p.rows);
}

// --- 5. Units -----------------------------------------------------------------
{
  const p = planImport(
    sheet([
      { category: "Cable", unit: "mtr" }, // unknown unit
      { category: "Grinder", unit: "Meter" }, // existing category, wrong unit
      { category: "Tape" }, // new category, no unit
      { category: "Hose", unit: "m" },
      { category: "hose", unit: "pcs", size: "2 inch" }, // same new category, other unit
    ]),
    catalog
  );
  check("unit: unknown unit lists the shop's units", msgs(p, 2).includes('Unknown unit "mtr"') && msgs(p, 2).includes("Meter (m)"), msgs(p, 2));
  check("unit: existing category, different unit", msgs(p, 3).includes("Grinder is counted in Piece"), msgs(p, 3));
  check("unit: new category needs a unit", msgs(p, 4).includes("Tape is a new category"), msgs(p, 4));
  check("unit: first new-category row is fine", row(p, 5)?.status === "new", row(p, 5));
  check("unit: later row disagrees with first", msgs(p, 6).includes("Row 5 made Hose a Meter category"), msgs(p, 6));
  check("unit: any error blocks the import", !p.canImport);
}

// --- 6. Numbers ---------------------------------------------------------------
{
  const p = planImport(
    sheet([
      { category: "Grinder", size: "a", opening_stock: "2.5" }, // pieces must be whole
      { category: "Wire", size: "b", opening_stock: "2.5" }, // meters may be decimal
      { category: "Grinder", size: "c", cost_rs: "abc" },
      { category: "Grinder", size: "d", low_stock: "-1" },
      { category: "Grinder", size: "e", cost_rs: "Rs 1,200.50" },
    ]),
    catalog
  );
  check("num: 2.5 pieces refused", msgs(p, 2).includes("whole number"), msgs(p, 2));
  check("num: 2.5 m allowed", row(p, 3)?.status === "new", row(p, 3));
  check("num: text cost refused", msgs(p, 4).includes("Cost is not a number"), msgs(p, 4));
  check("num: negative low-stock refused", msgs(p, 5).includes("can't be negative"), msgs(p, 5));
  const e = p.products.find((x) => x.size === "e");
  check("num: 'Rs 1,200.50' → 120050 paisa", e?.costPaisa === 120050, e);
}

// --- 7. Rows of the same product ----------------------------------------------
{
  const p = planImport(
    sheet([
      { category: "Grinder", brand: "Makita", size: "4" }, // duplicate (no colors)
      { category: "grinder", brand: "MAKITA", size: "4" },
      { category: "Pipe", unit: "m", size: "1", color: "Red" }, // mixed color / no color
      { category: "Pipe", unit: "m", size: "1" },
      { category: "Pipe", unit: "m", size: "2", color: "Red" }, // same color twice
      { category: "Pipe", unit: "m", size: "2", color: "red" },
      { category: "Pipe", unit: "m", size: "3", color: "Red", cost_rs: "10" }, // costs disagree
      { category: "Pipe", unit: "m", size: "3", color: "Blue", cost_rs: "12" },
      { category: "Pipe", unit: "m", size: "4", color: "Red", cost_rs: "10" }, // blank cost on 2nd row is fine
      { category: "Pipe", unit: "m", size: "4", color: "Blue" },
    ]),
    catalog
  );
  check("group: repeat without colors (case-insensitive)", msgs(p, 2).includes("appears twice in Shop (rows 2 and 3)") && msgs(p, 3).includes("appears twice in Shop (rows 2 and 3)"), [msgs(p, 2), msgs(p, 3)]);
  check("group: color on some rows only", msgs(p, 4).includes("Some rows of this product have a color"), msgs(p, 4));
  check("group: same color twice", msgs(p, 7).includes("Color red appears twice"), msgs(p, 7));
  check("group: costs disagree", msgs(p, 8).includes("Cost differs between rows 8, 9"), msgs(p, 8));
  check("group: blank cost on extra row is fine", row(p, 10)?.status === "new" && row(p, 11)?.status === "new", [row(p, 10), row(p, 11)]);
}

// --- 8. Already in the shop → skipped, never overwritten -----------------------
{
  const p = planImport(
    sheet([
      { category: "grinder", brand: "BOSCH", model: "gws 600", size: "4 INCH" },
      { category: "Grinder", brand: "Bosch", model: "GWS 600", size: "5 inch" },
    ]),
    catalog
  );
  check("skip: existing product matched ignoring case", row(p, 2)?.status === "skip" && msgs(p, 2).includes("PRD-0001"), row(p, 2));
  check("skip: different size is new", row(p, 3)?.status === "new", row(p, 3));
  check("skip: skips don't block the import", p.canImport && p.summary.skippedRows === 1, p.summary);
  check("skip: no brand created for an existing brand", p.create.brands.length === 0, p.create.brands);
}

// --- 9. Limits and swatches ----------------------------------------------------
{
  const p = planImport(sheet([{ category: "Grinder", model: "x".repeat(61) }]), catalog);
  check("limit: model over 60 chars refused", msgs(p, 2).includes("Model is too long"), msgs(p, 2));
  check("swatch: unknown color name gets neutral grey", swatchFor("Teal") === "#9ca3af");
  check("swatch: known names ignore case", swatchFor("BLACK") === "#111827");
}

// --- 10. Excel turned a size into a date ---------------------------------------
{
  const p = planImport(
    sheet([
      { category: "Wire", size: `${EXCEL_DATE_MARK}2026-07-29` },
      { category: "Wire", size: "7/29" }, // typed as text: fine
    ]),
    catalog
  );
  check("date: date cell refused with how-to-fix", msgs(p, 2).includes('"size" was turned into a date (2026-07-29)') && msgs(p, 2).includes("Format that column as Text"), msgs(p, 2));
  check("date: same value as text is fine", row(p, 3)?.status === "new", row(p, 3));
  check("date: blocks the import", !p.canImport);
}

// --- 12. Stock locations (client C) --------------------------------------------
{
  const p = planImport(
    sheet([
      { category: "Grinder", model: "L1", opening_stock: "5" }, // row 2: blank = Shop
      { category: "grinder", model: "L1", location: "warehouse", opening_stock: "30" }, // row 3: same product, Warehouse
      { category: "Grinder", model: "L2", location: "Warehouse" }, // row 4
      { category: "Grinder", model: "L2", location: "WAREHOUSE" }, // row 5: same product, same place again
      { category: "Wire", size: "L3", color: "Red", opening_stock: "100" }, // row 6: Red in Shop
      { category: "Wire", size: "L3", color: "Red", location: "Warehouse", opening_stock: "400" }, // row 7: Red in Warehouse
      { category: "Wire", size: "L3", color: "Blue", opening_stock: "50" }, // row 8: Blue in Shop
      { category: "Wire", size: "L4", color: "Red", location: "Warehouse" }, // row 9
      { category: "Wire", size: "L4", color: "Red", location: "Warehouse" }, // row 10: Red, Warehouse twice
      { category: "Grinder", model: "L5", location: "Godown 9" }, // row 11: unknown
    ]),
    catalog
  );
  const l1 = p.products.find((x) => x.model === "L1");
  check(
    "loc: one product, stock in Shop and Warehouse",
    JSON.stringify(l1?.stock) === JSON.stringify([
      { color: null, locationId: "loc_shop", openingMilli: 5000 },
      { color: null, locationId: "loc_wh", openingMilli: 30000 },
    ]),
    l1?.stock
  );
  check("loc: same product twice in one place is a repeat", msgs(p, 4).includes("appears twice in Warehouse (rows 4 and 5)"), msgs(p, 4));
  const l3 = p.products.find((x) => x.size === "L3");
  check(
    "loc: Red in two places + Blue — three stock entries",
    l3?.stock.map((s) => [s.locationId, s.openingMilli]).join() === ["loc_shop", 100000, "loc_wh", 400000, "loc_shop", 50000].join(),
    l3?.stock
  );
  check("loc: same color twice in one place", msgs(p, 9).includes("Color Red appears twice for this product in Warehouse"), msgs(p, 9));
  check("loc: unknown location lists the shop's", msgs(p, 11).includes('Unknown location "Godown 9". Use one of: Shop, Warehouse'), msgs(p, 11));
  check("loc: locations are never in 'create'", JSON.stringify(Object.keys(p.create)) === JSON.stringify(["categories", "brands", "colors"]), p.create);
  const g = planImport(sheet([{ Category: "Grinder", Godown: "Warehouse", Stock: "4", Model: "L6" }], ["Category", "Godown", "Stock", "Model"]), catalog);
  check("loc: 'Godown' header understood", g.canImport && g.products[0].stock[0].locationId === "loc_wh", g.rows);
}

// --- 13. A stock column per location (client C, 2026-12-01) ---------------------
{
  const H = ["category", "model", "color", "Shop stock", "Warehouse Stock", "cost_rs"];
  const p = planImport(
    sheet(
      [
        { category: "Grinder", model: "C1", "Shop stock": "50", "Warehouse Stock": "500", cost_rs: "8500" }, // row 2
        { category: "Grinder", model: "C2", "Shop stock": "7" }, // row 3: Shop only
        { category: "Grinder", model: "C3" }, // row 4: no stock anywhere
        { category: "Wire", model: "C4", color: "Red", "Shop stock": "100", "Warehouse Stock": "2.5" }, // row 5
        { category: "Wire", model: "C4", color: "Blue", "Warehouse Stock": "400" }, // row 6
        { category: "Grinder", model: "C5", "Shop stock": "2.5" }, // row 7: half a piece
        { category: "Grinder", model: "C6", "Shop stock": "1" }, // row 8
        { category: "Grinder", model: "C6", "Shop stock": "1" }, // row 9: repeat
      ],
      H
    ),
    catalog
  );
  const c1 = p.products.find((x) => x.model === "C1");
  check(
    "cols: one row → Shop 50 + Warehouse 500",
    JSON.stringify(c1?.stock.map((s) => [s.locationId, s.openingMilli])) === JSON.stringify([["loc_shop", 50000], ["loc_wh", 500000]]),
    c1?.stock
  );
  check("cols: blank column = nothing there", p.products.find((x) => x.model === "C2")?.stock.length === 1);
  const c3 = p.products.find((x) => x.model === "C3");
  check("cols: no stock at all still makes the product", c3?.stock.length === 1 && c3.stock[0].openingMilli === 0, c3?.stock);
  const c4 = p.products.find((x) => x.model === "C4");
  check(
    "cols: Red in both, Blue in Warehouse only — 3 entries",
    JSON.stringify(c4?.stock.map((s) => [s.locationId, s.openingMilli])) === JSON.stringify([["loc_shop", 100000], ["loc_wh", 2500], ["loc_wh", 400000]]),
    c4?.stock
  );
  check("cols: unit rules per column ('Shop stock: … whole number')", msgs(p, 7).includes("Shop stock: Piece must be a whole number"), msgs(p, 7));
  check("cols: same product twice is a repeat (no 'in Shop')", msgs(p, 8).includes("appears twice (rows 8 and 9)"), msgs(p, 8));
  check("cols: location columns aren't 'ignored'", p.ignoredColumns.length === 0, p.ignoredColumns);

  const typo = planImport(sheet([{ category: "Grinder", "Warehous stock": "5" }], ["category", "Warehous stock"]), catalog);
  check("cols: a typo'd location column blocks the file", typo.fileErrors.some((e) => e.includes('"Warehous stock" looks like stock for a location')), typo.fileErrors);
  const both = planImport(sheet([{ category: "Grinder", "Shop stock": "5", opening_stock: "5" }], ["category", "Shop stock", "opening_stock"]), catalog);
  check("cols: per-location columns + opening_stock in one file is refused", both.fileErrors.some((e) => e.includes("not both")), both.fileErrors);
  const alt = planImport(sheet([{ category: "Grinder", model: "C7", "Stock - Warehouse": "3", "WAREHOUSE QTY": "" }], ["category", "model", "Stock - Warehouse"]), catalog);
  check("cols: 'Stock - Warehouse' is understood too", alt.canImport && alt.products[0].stock[0].locationId === "loc_wh", alt);
  check("cols: templateHeaders gives a column per location", templateHeaders(["Shop", "Warehouse"]).join() === "category,unit,brand,model,size,variant,color,specification,Shop stock,Warehouse stock,cost_rs,low_stock");
  check("cols: locationStockColumn ignores real fields", locationStockColumn("Opening Stock", ["Shop"]) === null && locationStockColumn("low stock", ["Low"]) === null);
}

// --- 14. The New product form's opening-stock boxes (src/lib/opening-stock.ts) --
{
  const form = new Map([
    [openingField(null, "loc_shop"), "50"],
    [openingField(null, "loc_wh"), " 500 "],
    [openingField(null, "loc_gone"), "9"], // a location that no longer exists
  ]);
  const got = readOpenings((n) => form.get(n), [], ["loc_shop", "loc_wh"]);
  check("form: Shop 50 + Warehouse 500 read back by the names the form writes", JSON.stringify(got.map((o) => [o.locationId, o.text])) === JSON.stringify([["loc_shop", "50"], ["loc_wh", "500"]]), got);
  const colors = new Map([
    [openingField("red", "loc_wh"), "300"],
    [openingField("blue", "loc_shop"), "20"],
    [openingField("blue", "loc_wh"), ""],
  ]);
  const gc = readOpenings((n) => colors.get(n), ["red", "blue"], ["loc_shop", "loc_wh"]);
  check("form: per color per location, blanks skipped", JSON.stringify(gc.map((o) => [o.colorId, o.locationId, o.text])) === JSON.stringify([["red", "loc_wh", "300"], ["blue", "loc_shop", "20"]]), gc);
}

// --- 11. Only-skips file has nothing to import ---------------------------------
{
  const p = planImport(sheet([{ category: "Grinder", brand: "Bosch", model: "GWS 600", size: "4 inch" }]), catalog);
  check("nothing new: canImport is false", !p.canImport && p.summary.skippedRows === 1, p.summary);
}

console.log(`${checks - failures}/${checks} checks passed`);
if (failures) {
  console.error(`${failures} FAILED`);
  process.exit(1);
}
