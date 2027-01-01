// Turning spreadsheet files into the rows planImport checks, and back (client C,
// 2026-11-30). Pure: no package imports, so scripts/verify-sheet-file.mts can test
// it with real .xlsx files made by write-excel-file and read by read-excel-file's
// Node build. The page (products/import/import-client.tsx) does the one
// browser-only step — calling read-excel-file/browser — and hands the cells here.

import { EXCEL_DATE_MARK, RETYPE_MARK, templateHeaders, type RowResult, type Sheet } from "@/lib/product-import";

/** A cell as read-excel-file returns it (numbers kept as their exact text). */
export type RawCell = string | number | boolean | Date | null | undefined;

/** One cell → text. Dates get EXCEL_DATE_MARK so planImport can refuse them. */
export function cellText(v: RawCell): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return `${EXCEL_DATE_MARK}${isNaN(v.getTime()) ? "?" : v.toISOString().slice(0, 10)}`;
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return String(v);
}

/**
 * Rows of cells → Sheet. The first row with anything in it is the header row.
 * `data[0]` must be the sheet's row 1 (read-excel-file keeps blank rows except at
 * the very end), so a row's position gives its real Excel row number for messages.
 */
export function toSheet(data: RawCell[][]): Sheet {
  const h = data.findIndex((r) => r.some((c) => cellText(c).trim()));
  if (h === -1) return { headers: [], rows: [] };
  return {
    headers: data[h].map(cellText),
    rows: data.slice(h + 1).map((cells, i) => ({ line: h + 2 + i, cells: cells.map(cellText) })),
  };
}

/**
 * CSV text → rows of cells. Handles quotes, commas and line breaks inside quotes,
 * "" as an escaped quote, CRLF, and the BOM Excel puts at the start of "CSV UTF-8".
 */
export function parseCsv(text: string): string[][] {
  const s = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (c !== "\r") field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Files we hand back to the owner
// ---------------------------------------------------------------------------

/** One sheet as write-excel-file takes it (structurally compatible with its type). */
export type OutSheet = {
  sheet: string;
  data: (string | number | null)[][];
  columns?: { width: number }[];
  stickyRowsCount?: number;
};

export type ShopLists = {
  units: { name: string; short: string; decimals: boolean }[];
  categories: { name: string; unit: string }[];
  brands: string[];
  colors: string[];
  locations: string[]; // client C — Shop first
};

const widths = (...w: number[]) => w.map((width) => ({ width }));

/**
 * The downloadable template. The Products sheet has ONLY the header row — example
 * rows live on "How to fill", because examples left on the Products sheet by
 * mistake would be imported as real products.
 */
export function templateSheets(lists: ShopLists): OutSheet[] {
  const locs = lists.locations.length ? lists.locations : ["Shop"];
  const headers = templateHeaders(locs);
  // Example rows by column name, so they line up whatever the shop's locations are:
  // the first location gets one figure, the second (if any) another.
  const example = (v: Record<string, string>, stock: [string, string?]) =>
    headers.map((h) => {
      const i = locs.findIndex((l) => `${l} stock` === h);
      return i === 0 ? stock[0] : i === 1 ? (stock[1] ?? "") : i > 1 ? "" : (v[h] ?? "");
    });
  const stockCols = locs.map((l) => `"${l} stock"`).join(", ");
  const howTo: (string | null)[][] = [
    ["How to fill the Products sheet"],
    [],
    ["• One row per product. A product that comes in several colors gets ONE ROW PER COLOR."],
    ["• category is required — it is the product's name (Grinder, Cutting Disc, Wire…)."],
    ["• unit is only needed for a NEW category. Use a unit from the 'Your lists' sheet."],
    [`• Opening stock goes in the column for where it is: ${stockCols}. Leave a column blank if there's none there.`],
    ["• New categories, brands and colors are created for you. New units and locations are not — add them in the app first."],
    ["• Products that already exist are skipped, never changed."],
    ["• Sizes like 7/29 or 4/1: format the size column as Text first, or Excel turns them into dates."],
    ["• Leave the first row (the column names) as it is."],
    [],
    ["Example rows (copy the pattern to the Products sheet — these are not imported):"],
    headers,
    example({ category: "Grinder", unit: "Piece", brand: "Bosch", model: "GWS 600", size: "4 inch", specification: "670W, 11000 rpm", cost_rs: "8500", low_stock: "2" }, ["50", "500"]),
    example({ category: "Pipe", unit: "Meter", brand: "Dadex", size: "1 inch", variant: "Class B", color: "Red", cost_rs: "90", low_stock: "20" }, ["120", "900"]),
    example({ category: "Pipe", unit: "Meter", brand: "Dadex", size: "1 inch", variant: "Class B", color: "Blue", cost_rs: "90", low_stock: "20" }, ["60"]),
  ];
  const longest = Math.max(
    lists.units.length,
    lists.categories.length,
    lists.brands.length,
    lists.colors.length,
    lists.locations.length
  );
  const yourLists: (string | null)[][] = [
    ["Units", "Decimals?", "", "Categories", "Counted in", "", "Brands", "", "Colors", "", "Locations"],
  ];
  for (let i = 0; i < longest; i++) {
    const u = lists.units[i];
    const c = lists.categories[i];
    yourLists.push([
      u ? `${u.name} (${u.short})` : null,
      u ? (u.decimals ? "yes" : "whole only") : null,
      null,
      c?.name ?? null,
      c?.unit ?? null,
      null,
      lists.brands[i] ?? null,
      null,
      lists.colors[i] ?? null,
      null,
      lists.locations[i] ?? null,
    ]);
  }
  return [
    {
      sheet: "Products",
      data: [headers],
      columns: widths(18, 10, 16, 14, 12, 14, 12, 30, ...locs.map(() => 16), 10, 10),
      stickyRowsCount: 1,
    },
    { sheet: "How to fill", data: howTo, columns: widths(18, 10, 12, 12, 10, 10, 8, 18, ...locs.map(() => 16), 10, 10) },
    { sheet: "Your lists", data: yourLists, columns: widths(20, 12, 3, 20, 14, 3, 20, 3, 16, 3, 16), stickyRowsCount: 1 },
  ];
}

/**
 * The rows that were NOT imported (errors and skips), as a sheet the owner can fix
 * and re-upload: the original columns plus Row and Problem at the end.
 * `retypeDates`: the sheet has no date columns, so a date is a size Excel damaged.
 * As plain text it would be imported as the size, so it asks to be typed again.
 */
export function problemRowsSheet(sheet: Sheet, results: RowResult[], { retypeDates = false } = {}): OutSheet {
  const byLine = new Map(results.map((r) => [r.line, r]));
  const data: (string | number | null)[][] = [[...sheet.headers, "Row", "Problem"]];
  for (const r of sheet.rows) {
    const res = byLine.get(r.line);
    if (!res || res.status === "new") continue;
    const cells = sheet.headers.map((_, i) => (r.cells[i] ?? "").replace(EXCEL_DATE_MARK, retypeDates ? `${RETYPE_MARK} ` : ""));
    data.push([...cells, r.line, res.messages.join(" ")]);
  }
  return { sheet: "Not imported", data, stickyRowsCount: 1 };
}
