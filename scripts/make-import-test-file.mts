/**
 * Writes test sheets for trying the import page at full size.
 *
 *   npm run import:test-file            (600 products)
 *   npm run import:test-file -- 2000    (any size)
 *
 * Creates, in import-data/ (git-ignored):
 *   zz-import-test-<N>.xlsx         — clean: should import with no problems
 *   zz-import-test-<N>-broken.xlsx  — same + 6 deliberately broken rows
 *
 * Everything is named "ZZ Test …" so it is obvious in the app and can be removed
 * with `npm run import:test-cleanup`. Uses the Piece (pcs) and Meter (m) units,
 * which every install has. No database access.
 */
import { join } from "node:path";
import writeExcelFile from "write-excel-file/node";
const N = Number(process.argv[2] ?? 600);
type Cell = string | number | Date | null;
// This script writes cells by POSITION, so it keeps its own column list rather
// than the app's template (which gained "location" — that would shift every cell).
// The import accepts any column order; a missing location column means Shop.
const head = ["category", "unit", "brand", "model", "size", "variant", "color", "specification", "opening_stock", "cost_rs", "low_stock"];
const row = (...cells: Cell[]): Cell[] => cells;

const rows: Cell[][] = [head];
for (let i = 0; i < N; i++) {
  const byMeter = i % 7 === 3;
  const category = byMeter ? "ZZ Test Pipe" : `ZZ Test Tool ${i % 6}`;
  const unit = byMeter ? "m" : "pcs";
  const base: Cell[] = [category, unit, `ZZ Test Brand ${i % 11}`, `ZT-${1000 + i}`, `${(i % 9) + 1} inch`, i % 3 ? "" : "Heavy"];
  const tail: Cell[] = [`ZZ test spec ${i}`, byMeter ? 120.5 : i % 40, 100 + (i % 250), 5];
  if (i % 4 === 0) {
    rows.push(row(...base, "ZZ Test Teal", ...tail));
    rows.push(row(...base, "ZZ Test Plum", ...tail));
  } else {
    rows.push(row(...base, "", ...tail));
  }
}

const broken: Cell[][] = [
  ...rows,
  row("ZZ Test Tool 0", "", "ZZ Test Brand 0", "ZT-BAD-1", "1 inch", "", "", "", 2.5, 10, 1), // 2.5 pieces
  row("ZZ Test Cable", "mtr", "", "ZT-BAD-2", "", "", "", "", 5, 10, 1), // unknown unit
  row("ZZ Test Pipe", "m", "", "ZT-BAD-3", new Date(Date.UTC(2026, 6, 29)), "", "", "", 5, 10, 1), // size became a date
  row("ZZ Test Tool 1", "", "", "ZT-BAD-4", "", "", "", "", "", "abc", 1), // cost not a number
  row("ZZ Test Tool 2", "", "", "ZT-BAD-5", "", "", "", "", 1, 10, 1), // duplicate pair…
  row("ZZ Test Tool 2", "", "", "ZT-BAD-5", "", "", "", "", 1, 10, 1), // …same product twice
];

const dir = join(process.cwd(), "import-data");
const clean = join(dir, `zz-import-test-${N}.xlsx`);
const bad = join(dir, `zz-import-test-${N}-broken.xlsx`);
await writeExcelFile(rows, { sheet: "Products", dateFormat: "dd/mm/yyyy" }).toFile(clean);
await writeExcelFile(broken, { sheet: "Products", dateFormat: "dd/mm/yyyy" }).toFile(bad);
console.log(`Wrote ${clean}\n  ${rows.length - 1} rows → ${N} products`);
console.log(`Wrote ${bad}\n  ${broken.length - 1} rows — expect 6 Problem rows in the preview and Import disabled`);
