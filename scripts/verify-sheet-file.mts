/**
 * Checks src/lib/sheet-file.ts with REAL .xlsx files: written by write-excel-file,
 * read back by read-excel-file (the Node build — its docs say the parsing is the
 * same as the browser build the import page uses).
 *
 *   npm run verify:sheet-file
 *
 * No database. Files go to a temp folder that is deleted afterwards.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import writeExcelFile from "write-excel-file/node";
import { readSheet } from "read-excel-file/node";
import { toSheet, parseCsv, templateSheets, problemRowsSheet, cellText } from "../src/lib/sheet-file.ts";
import { planImport, EXCEL_DATE_MARK, templateHeaders, type Catalog } from "../src/lib/product-import.ts";

let failures = 0;
let checks = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  checks++;
  if (!ok) {
    failures++;
    console.error(`FAIL ${label}${detail === undefined ? "" : `\n     ${JSON.stringify(detail)}`}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), "sheet-file-"));
const read = (path: string) => readSheet(path, { parseNumber: (s: string) => s });

const catalog: Catalog = {
  units: [
    { id: "u_pcs", name: "Piece", short: "pcs", decimals: false },
    { id: "u_m", name: "Meter", short: "m", decimals: true },
  ],
  categories: [{ id: "c_wire", name: "Wire", unitId: "u_m" }],
  brands: [],
  colors: [],
  locations: [{ id: "loc_shop", name: "Shop" }, { id: "loc_wh", name: "Warehouse" }],
  products: [],
};

try {
  // --- 1. Row numbers, blank middle rows, numbers, dates ----------------------
  {
    const path = join(dir, "products.xlsx");
    await writeExcelFile([
      ["category", "size", "opening_stock", "cost_rs", "color"], // row 1
      ["Wire", "1.5mm", 2.5, 1200, "Red"], // row 2
      [null, null, null, null, null], // row 3: blank
      ["Wire", new Date(Date.UTC(2026, 6, 29)), 10, 99.95, "Blue"], // row 4: Excel made the size a date
      ["Wire", "7/29", 0.125, "1,200", true], // row 5
    ], { dateFormat: "dd/mm/yyyy" }).toFile(path);

    const sheet = toSheet(await read(path));
    check("xlsx: headers", sheet.headers.join() === "category,size,opening_stock,cost_rs,color", sheet.headers);
    const lines = sheet.rows.filter((r) => r.cells.some((c) => c.trim())).map((r) => r.line);
    check("xlsx: real Excel row numbers kept across a blank row", lines.join() === "2,4,5", sheet.rows);
    const r2 = sheet.rows.find((r) => r.line === 2)!;
    check("xlsx: 2.5 read exactly", r2.cells[2] === "2.5", r2.cells);
    check("xlsx: 1200 read as text '1200'", r2.cells[3] === "1200", r2.cells);
    const r4 = sheet.rows.find((r) => r.line === 4)!;
    check("xlsx: date cell marked", r4.cells[1] === `${EXCEL_DATE_MARK}2026-07-29`, r4.cells[1]);
    check("xlsx: 99.95 exact (no float noise)", r4.cells[3] === "99.95", r4.cells[3]);
    const r5 = sheet.rows.find((r) => r.line === 5)!;
    check("xlsx: '7/29' typed as text stays text", r5.cells[1] === "7/29", r5.cells[1]);
    check("xlsx: 0.125 exact", r5.cells[2] === "0.125", r5.cells[2]);
    check("xlsx: boolean → TRUE", r5.cells[4] === "TRUE", r5.cells[4]);

    const plan = planImport(sheet, catalog);
    check("xlsx→plan: date row refused with its real row number", plan.rows.find((r) => r.line === 4)?.status === "error", plan.rows);
    check("xlsx→plan: other rows fine", ["2", "5"].every((l) => plan.rows.find((r) => String(r.line) === l)?.status === "new"), plan.rows);

    // The "not imported" download round-trips: only row 4, date mark stripped, reason attached.
    const out = problemRowsSheet(sheet, plan.rows);
    check("problems: header + 1 row", out.data.length === 2, out.data);
    check("problems: Row and Problem columns added", out.data[0].slice(-2).join() === "Row,Problem" && out.data[1].at(-2) === 4, out.data);
    check("problems: date shown without the internal mark", !String(out.data[1][1]).includes(EXCEL_DATE_MARK), out.data[1]);
  }

  // --- 2. Header not in row 1 -------------------------------------------------
  {
    const path = join(dir, "offset.xlsx");
    await writeExcelFile([
      ["Shop stock list — November"], // row 1: a title
      [], // row 2
      ["category", "size"], // row 3
      ["Wire", "2.5mm"], // row 4
    ]).toFile(path);
    const raw = await read(path);
    // A title row counts as "the first non-empty row", so it becomes the header and
    // the real headers become data — planImport then says the category column is
    // missing. That's the honest answer; check the message is the clear one.
    const plan = planImport(toSheet(raw), catalog);
    check("offset: title row → clear 'needs a category column' message", plan.fileErrors.some((e) => e.includes('"category" column')), plan.fileErrors);
  }
  {
    const path = join(dir, "leading-blank.xlsx");
    await writeExcelFile([[], ["category", "size"], ["Wire", "2.5mm"]]).toFile(path);
    const sheet = toSheet(await read(path));
    const real = sheet.rows.filter((r) => r.cells.some((c) => c.trim()));
    check("leading blank row: header found, data on Excel row 3", sheet.headers[0] === "category" && real[0]?.line === 3, { headers: sheet.headers, rows: sheet.rows });
  }

  // --- 3. The template --------------------------------------------------------
  {
    const path = join(dir, "template.xlsx");
    const sheets = templateSheets({
      units: [{ name: "Piece", short: "pcs", decimals: false }, { name: "Meter", short: "m", decimals: true }],
      categories: [{ name: "Wire", unit: "m" }],
      brands: ["Bosch"],
      colors: ["Red", "Blue"],
      locations: ["Shop", "Warehouse"],
    });
    await writeExcelFile(sheets).toFile(path);
    const first = toSheet(await read(path)); // the page reads the FIRST sheet
    check("template: first sheet has exactly the template columns", first.headers.join() === templateHeaders(["Shop", "Warehouse"]).join() && first.headers.includes("Warehouse stock"), first.headers);
    check("template: only complaint is 'no product rows' (Warehouse stock column recognised)", planImport(first, catalog).fileErrors.length === 1, planImport(first, catalog).fileErrors);
    check("template: no example rows on the Products sheet", first.rows.every((r) => r.cells.every((c) => !c.trim())), first.rows);
    const plan = planImport(first, catalog);
    check("template: every column recognised", plan.ignoredColumns.length === 0, plan.ignoredColumns);
    check("template: empty template → 'no product rows'", plan.fileErrors.some((e) => e.includes("no product rows")), plan.fileErrors);
    const lists = await readSheet(path, "Your lists");
    check("template: 'Your lists' sheet lists brands", lists.some((r) => r.includes("Bosch")), lists);
  }

  // --- 4. CSV -------------------------------------------------------------------
  {
    const rows = parseCsv('﻿category,size,specification\r\nWire,"1,5mm","Copper, ""grade A""\nsecond line"\r\n\r\nPipe,1 inch,\n');
    check("csv: BOM stripped from first header", rows[0][0] === "category", rows[0]);
    check("csv: quoted comma", rows[1][1] === "1,5mm", rows[1]);
    check('csv: "" and newline inside quotes', rows[1][2] === 'Copper, "grade A"\nsecond line', rows[1][2]);
    check("csv: blank line kept as a row (keeps row numbers)", rows.length === 4 && rows[2].join() === "", rows);
    const sheet = toSheet(rows);
    check("csv: Pipe on row 4", sheet.rows.find((r) => r.cells[0] === "Pipe")?.line === 4, sheet.rows);
  }

  // --- 5. cellText edge cases -----------------------------------------------------
  check("cellText: null → ''", cellText(null) === "");
  check("cellText: invalid date marked, not thrown", cellText(new Date("x")) === `${EXCEL_DATE_MARK}?`);
} catch (e) {
  failures++;
  console.error("ERROR", e);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`${checks - failures}/${checks} checks passed`);
if (failures) {
  console.error(`${failures} FAILED`);
  process.exit(1);
}
