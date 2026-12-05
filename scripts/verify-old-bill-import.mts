/**
 * Checks the old-bill import rules (src/lib/old-bill-import.ts) with made-up
 * sheets, and the template round trip through real .xlsx files: written by
 * write-excel-file, read back by read-excel-file's Node build (the same parser
 * the import page uses in the browser). No database.
 *
 *   npm run verify:old-bill-import
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import writeExcelFile from "write-excel-file/node";
import { readSheet } from "read-excel-file/node";
import { toSheet } from "../src/lib/sheet-file.ts";
import { BILL_TEMPLATE_HEADERS, billTemplateSheets, parseBillDate, planBillImport, type BillCatalog, type Sheet } from "../src/lib/old-bill-import.ts";

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) console.log(`  ok   ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}`, detail ?? "");
  }
}

const catalog: BillCatalog = {
  units: [
    { id: "u1", name: "Piece", short: "pcs", decimals: false },
    { id: "u2", name: "Meter", short: "m", decimals: true },
  ],
  customers: [
    { id: "c1", name: "Ahmed Traders", phone: "0300-1111111" },
    { id: "c2", name: "Bilal Hardware", phone: "0300-2222222" },
    { id: "c3", name: "Bilal Hardware", phone: "0300-3333333" },
  ],
  products: [
    { id: "p1", code: "PRD-0001", label: "Grinder", unit: "pcs", unitDecimals: false, costPaisa: 800000, colors: [] },
    { id: "p2", code: "PRD-0002", label: "Pipe", unit: "m", unitDecimals: true, costPaisa: 9000, colors: [{ id: "red", name: "Red" }] },
  ],
  existingOldBills: { "500": 12 },
  today: "2026-12-05",
};

const H = ["old_bill_no", "date", "customer", "phone", "product_code", "item", "color", "unit", "qty", "rate_rs", "paid_rs", "paid_by", "record_only", "notes"];
const sheet = (...rows: string[][]): Sheet => ({ headers: H, rows: rows.map((cells, i) => ({ line: i + 2, cells })) });
const r = (v: Partial<Record<string, string>>) => H.map((h) => v[h] ?? "");

console.log("dates");
check("15/03/2026 is day first", parseBillDate("15/03/2026") === "2026-03-15");
check("1/4/26 two-digit year", parseBillDate("1/4/26") === "2026-04-01");
check("ISO", parseBillDate("2026-03-15") === "2026-03-15");
check("31/02/2026 refused", parseBillDate("31/02/2026") === null);
check("text refused", parseBillDate("March") === null);

console.log("rules");
{
  const p = planBillImport(
    sheet(
      r({ old_bill_no: "1", date: "15/03/2026", customer: "ahmed traders", product_code: "prd-0001", qty: "2", rate_rs: "9500", paid_rs: "10000", paid_by: "cash" }),
      r({ old_bill_no: "1", item: "Cutting wheel", qty: "10", rate_rs: "120" }),
      r({ old_bill_no: "2", date: "16/03/2026", customer: "New Shop", item: "Rod", unit: "m", qty: "2.5", rate_rs: "40", record_only: "yes" }),
      r({ old_bill_no: "3", date: "16/03/2026", customer: "Bilal Hardware", phone: "0300 3333333", product_code: "PRD-0002", color: "red", qty: "1.5", rate_rs: "100" })
    ),
    catalog
  );
  check("good file can import", p.canImport, p.rows);
  check("3 bills", p.bills.length === 3);
  const b1 = p.bills.find((b) => b.oldBillNo === "1")!;
  check("bill 1 total 20200 Rs", b1.totalPaisa === 2020000, b1.totalPaisa);
  check("bill 1 matched existing customer by name", "id" in b1.customer && b1.customer.id === "c1");
  check("bill 1 paid cash", b1.paidPaisa === 1000000 && b1.method === "CASH");
  check("bill 1 stock line + free-text line", b1.items[0].productId === "p1" && b1.items[1].productId === null && b1.items[1].unit === "pcs");
  const b2 = p.bills.find((b) => b.oldBillNo === "2")!;
  check("bill 2 record only, new customer", b2.recordOnly && "create" in b2.customer);
  check("record-only bills don't count in totals", p.summary.totalPaisa === b1.totalPaisa + p.bills.find((b) => b.oldBillNo === "3")!.totalPaisa);
  const b3 = p.bills.find((b) => b.oldBillNo === "3")!;
  check("same-name customers told apart by phone", "id" in b3.customer && b3.customer.id === "c3");
  check("color matched", b3.items[0].colorId === "red");
  check("new customers listed", p.newCustomers.join() === "New Shop");
}
{
  const p = planBillImport(
    sheet(
      r({ old_bill_no: "500", date: "15/03/2026", customer: "Ahmed Traders", item: "x", qty: "1", rate_rs: "1" }),
      r({ old_bill_no: "7", date: "15/03/2026", customer: "Ahmed Traders", item: "x", qty: "1", rate_rs: "1" })
    ),
    catalog
  );
  check("already-entered old bill skipped", p.rows[0].status === "skip" && p.summary.skippedBills === 1);
  check("rest still imports", p.canImport && p.bills.length === 1);
}
const errorsFor = (...rows: string[][]) => planBillImport(sheet(...rows), catalog);
check("same name, no phone → problem", !errorsFor(r({ old_bill_no: "8", date: "1/1/2026", customer: "Bilal Hardware", item: "x", qty: "1", rate_rs: "1" })).canImport);
check("cheque refused", !errorsFor(r({ old_bill_no: "8", date: "1/1/2026", customer: "Ahmed Traders", item: "x", qty: "1", rate_rs: "100", paid_rs: "50", paid_by: "cheque" })).canImport);
check("future date refused", !errorsFor(r({ old_bill_no: "8", date: "1/1/2027", customer: "Ahmed Traders", item: "x", qty: "1", rate_rs: "1" })).canImport);
check("paid more than total refused", !errorsFor(r({ old_bill_no: "8", date: "1/1/2026", customer: "Ahmed Traders", item: "x", qty: "1", rate_rs: "1", paid_rs: "5" })).canImport);
check("record only with payment refused", !errorsFor(r({ old_bill_no: "8", date: "1/1/2026", customer: "Ahmed Traders", item: "x", qty: "1", rate_rs: "9", paid_rs: "5", record_only: "yes" })).canImport);
check("decimal pcs refused", !errorsFor(r({ old_bill_no: "8", date: "1/1/2026", customer: "Ahmed Traders", product_code: "PRD-0001", qty: "1.5", rate_rs: "1" })).canImport);
{
  const p = errorsFor(
    r({ old_bill_no: "8", date: "1/1/2026", customer: "Ahmed Traders", item: "x", qty: "1", rate_rs: "1" }),
    r({ old_bill_no: "8", customer: "Bilal Hardware", phone: "0300-2222222", item: "y", qty: "1", rate_rs: "1" })
  );
  check("two customers on one bill refused, whole bill held", !p.canImport && p.rows.every((x) => x.status === "error"));
}
{
  const p = planBillImport({ headers: ["bill", "date"], rows: [{ line: 2, cells: ["1", "1/1/2026"] }] }, catalog);
  check("missing columns is a file error", p.fileErrors.length > 0 && !p.canImport);
}

console.log("xlsx round trip");
const dir = mkdtempSync(join(tmpdir(), "old-bill-import-"));
try {
  // The template's first sheet reads back as exactly the template headers.
  const tpl = join(dir, "template.xlsx");
  await writeExcelFile(billTemplateSheets(catalog.units, [{ code: "PRD-0001", label: "Grinder" }])).toFile(tpl);
  const back = toSheet(await readSheet(tpl, { parseNumber: (s: string) => s }));
  check("template headers read back", back.headers.join() === BILL_TEMPLATE_HEADERS.join(), back.headers);

  // A filled file with a real Excel DATE cell (not text) imports with that date.
  const filled = join(dir, "filled.xlsx");
  await writeExcelFile(
    [
      BILL_TEMPLATE_HEADERS,
      ["901", new Date(Date.UTC(2026, 2, 15)), "Ahmed Traders", null, "PRD-0001", null, null, null, 2, 9500, 5000, "cash", null, null],
    ],
    { dateFormat: "dd/mm/yyyy" }
  ).toFile(filled);
  const fs = toSheet(await readSheet(filled, { parseNumber: (s: string) => s }));
  const p = planBillImport(fs, catalog);
  check("Excel date cell accepted", p.canImport && p.bills[0]?.date === "2026-03-15", p.rows);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
