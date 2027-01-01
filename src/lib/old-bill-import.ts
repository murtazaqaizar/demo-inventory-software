// Excel import of OLD PAPER BILLS — the checking logic (client request
// 2026-12-05: "will old bills be given add in excel").
//
// Pure, like product-import.ts: sheet rows + a snapshot of the shop in, a plan
// out, no database. The server runs it for the preview and again right before
// writing, so the browser can't talk it into saving what the rules refuse.
//
// Sheet shape: ONE ROW PER ITEM. Rows with the same old bill number are one bill.
// The bill's own details (date, customer, paid, record only, notes) may be on its
// first row only, or repeated on every row — but not different on two rows.
//
// What an imported bill is: exactly an old bill typed in by hand (isOld). It
// never moves stock and never changes a customer's last rate. "Record only" bills
// count nowhere (status RECORD); the rest count in the customer's balance and,
// for what was paid, in cash or bank on the bill's date.
//
// Defaults chosen for the client (2026-12-05):
//   - A customer not in the system yet is CREATED (shown by name in the preview).
//   - A product code that matches makes a stock line; anything else is a
//     free-text line, like a custom line on a bill.
//   - An old bill number already entered is SKIPPED, so the same file can be
//     uploaded again after fixing its problems.

import { lineAmount, qtyError, toMilli, PIECE, type Unit } from "@/lib/qty";
import { formatPKR, rupeesToPaisa } from "@/lib/money";
import { cashSaleError } from "@/lib/bill-rules";
import { EXCEL_DATE_MARK, normalizeHeader, type RowResult, type RowStatus, type Sheet } from "@/lib/product-import";

export type { RowResult, RowStatus, Sheet };

/** What the shop already has — loaded by the server, passed in. */
export type BillCatalog = {
  units: (Unit & { id: string })[];
  customers: { id: string; name: string; phone: string | null; isCashCustomer?: boolean }[];
  products: {
    id: string;
    code: string;
    label: string;
    unit: string; // short label
    unitDecimals: boolean;
    costPaisa: number;
    colors: { id: string; name: string }[];
  }[];
  /** Old bill numbers already entered (not voided), lower-cased → bill number. */
  existingOldBills: Record<string, number>;
  /** Today, YYYY-MM-DD in the shop's time — bills can't be dated after it. */
  today: string;
};

export type CustomerRef = { id: string } | { create: string; phone: string | null };

export type PlannedLine = {
  line: number;
  productId: string | null;
  description: string | null;
  unit: string;
  qtyMilli: number;
  colorId: string | null;
  ratePaisa: number;
  unitCostPaisa: number;
};

export type PlannedBill = {
  oldBillNo: string;
  lines: number[];
  date: string; // YYYY-MM-DD
  customer: CustomerRef;
  customerName: string;
  items: PlannedLine[];
  totalPaisa: number;
  paidPaisa: number;
  method: "CASH" | "ONLINE" | null; // how it was paid, when paidPaisa > 0
  recordOnly: boolean;
  notes: string | null;
};

export type BillImportPlan = {
  fileErrors: string[];
  ignoredColumns: string[];
  rows: RowResult[];
  bills: PlannedBill[];
  newCustomers: string[];
  summary: {
    rows: number;
    bills: number;
    skippedRows: number;
    errorRows: number;
    skippedBills: number;
    recordOnlyBills: number;
    freeTextLines: number;
    totalPaisa: number; // bills that count
    paidPaisa: number;
  };
  canImport: boolean;
};

export const MAX_BILL_ROWS = 5000;

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

export type BillField =
  | "old_bill_no"
  | "date"
  | "customer"
  | "phone"
  | "product_code"
  | "item"
  | "color"
  | "unit"
  | "qty"
  | "rate_rs"
  | "paid_rs"
  | "paid_by"
  | "record_only"
  | "notes";

/** The template's columns, in order. */
export const BILL_TEMPLATE_HEADERS: BillField[] = [
  "old_bill_no",
  "date",
  "customer",
  "phone",
  "product_code",
  "item",
  "color",
  "unit",
  "qty",
  "rate_rs",
  "paid_rs",
  "paid_by",
  "record_only",
  "notes",
];

const ALIASES: Record<string, BillField> = {
  old_bill_no: "old_bill_no",
  old_bill: "old_bill_no",
  old_bill_number: "old_bill_no",
  bill_no: "old_bill_no",
  bill_number: "old_bill_no",
  paper_bill_no: "old_bill_no",
  date: "date",
  bill_date: "date",
  customer: "customer",
  customer_name: "customer",
  party: "customer",
  name: "customer",
  phone: "phone",
  mobile: "phone",
  customer_phone: "phone",
  product_code: "product_code",
  code: "product_code",
  item_code: "product_code",
  item: "item",
  item_name: "item",
  description: "item",
  product: "item",
  color: "color",
  colour: "color",
  unit: "unit",
  qty: "qty",
  quantity: "qty",
  rate_rs: "rate_rs",
  rate: "rate_rs",
  price: "rate_rs",
  price_rs: "rate_rs",
  paid_rs: "paid_rs",
  paid: "paid_rs",
  received: "paid_rs",
  received_rs: "paid_rs",
  amount_paid: "paid_rs",
  paid_by: "paid_by",
  method: "paid_by",
  payment_method: "paid_by",
  record_only: "record_only",
  record: "record_only",
  notes: "notes",
  note: "notes",
  remarks: "notes",
};

export function billFieldOf(header: string): BillField | null {
  return ALIASES[normalizeHeader(header)] ?? null;
}

// ---------------------------------------------------------------------------
// Small parsers
// ---------------------------------------------------------------------------

const tidy = (s: string | undefined) => (s ?? "").replace(EXCEL_DATE_MARK, "").trim().replace(/\s+/g, " ");
const low = (s: string) => s.toLowerCase();
const digits = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "");

function parseNumber(raw: string): number | null {
  const s = raw.replace(/,/g, "").replace(/^rs\.?\s*/i, "").trim();
  if (!s) return null;
  return Number(s);
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * A bill date: an Excel date cell, 2026-03-15, or 15/03/2026 (also 15-03-2026,
 * 15.03.2026, and a two-digit year). Day first — the way dates are written in
 * Pakistan. Returns YYYY-MM-DD, or null when it isn't a real date.
 */
export function parseBillDate(raw: string): string | null {
  const s = raw.startsWith(EXCEL_DATE_MARK) ? raw.slice(EXCEL_DATE_MARK.length) : raw.trim();
  let y: number, m: number, d: number;
  let match = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/);
  if (match) {
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if ((match = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/))) {
    [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (y < 100) y += 2000;
  } else return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

function parseYesNo(raw: string): boolean | null | "bad" {
  const s = low(raw);
  if (!s) return null;
  if (["yes", "y", "true", "1", "record", "record only"].includes(s)) return true;
  if (["no", "n", "false", "0", "counts", "count", "counts in accounts"].includes(s)) return false;
  return "bad";
}

function parseMethod(raw: string): "CASH" | "ONLINE" | "CHEQUE" | null | "bad" {
  const s = low(raw);
  if (!s) return null;
  if (["cash", "naqd"].includes(s)) return "CASH";
  if (["online", "bank", "bank transfer", "transfer", "ibft", "easypaisa", "jazzcash"].includes(s)) return "ONLINE";
  if (["cheque", "check", "chq"].includes(s)) return "CHEQUE";
  return "bad";
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

type Draft = {
  oldBillNo: string;
  lines: number[];
  date?: string;
  customerName?: string;
  phone?: string;
  paidRaw?: string;
  methodRaw?: string;
  recordRaw?: string;
  notes?: string;
  items: PlannedLine[];
};

export function planBillImport(sheet: Sheet, catalog: BillCatalog): BillImportPlan {
  const fileErrors: string[] = [];
  const results = new Map<number, RowResult>();
  const result = (line: number) => {
    const r = results.get(line) ?? { line, status: "new" as RowStatus, messages: [] };
    results.set(line, r);
    return r;
  };
  const fail = (line: number, msg: string) => {
    const r = result(line);
    r.status = "error";
    r.messages.push(/[.!?]$/.test(msg) ? msg : `${msg}.`);
  };
  const note = (line: number, msg: string) => result(line).messages.push(msg);

  // --- Columns -------------------------------------------------------------
  const fieldAt = sheet.headers.map(billFieldOf);
  const col = new Map<BillField, number>();
  sheet.headers.forEach((h, i) => {
    const f = fieldAt[i];
    if (!f) return;
    if (col.has(f)) fileErrors.push(`Two columns mean "${f}" ("${tidy(h)}" is the second). Remove one.`);
    else col.set(f, i);
  });
  const ignoredColumns = sheet.headers.filter((h, i) => tidy(h) && !fieldAt[i]).map(tidy);
  for (const need of ["old_bill_no", "date", "customer", "qty", "rate_rs"] as const) {
    if (!col.has(need)) fileErrors.push(`The sheet needs a "${need}" column.`);
  }
  if (!col.has("product_code") && !col.has("item")) {
    fileErrors.push('The sheet needs a "product_code" or an "item" column, to say what was sold.');
  }

  const get = (cells: string[], f: BillField) => {
    const i = col.get(f);
    return i === undefined ? "" : tidy(cells[i]);
  };
  const filled = sheet.rows.filter((r) => r.cells.some((c) => tidy(c)));
  if (filled.length === 0 && fileErrors.length === 0) fileErrors.push("The sheet has no rows to import.");
  if (filled.length > MAX_BILL_ROWS) {
    fileErrors.push(`The sheet has ${filled.length} rows; the most in one file is ${MAX_BILL_ROWS}. Split it into smaller files.`);
  }
  if (fileErrors.length) return emptyPlan(fileErrors, ignoredColumns, filled.length);

  // --- Lookups ---------------------------------------------------------------
  const productByCode = new Map(catalog.products.map((p) => [low(p.code), p]));
  const unitByName = new Map<string, Unit>();
  for (const u of catalog.units) {
    unitByName.set(low(u.name), u);
    unitByName.set(low(u.short), u);
  }
  const unitList = catalog.units.map((u) => `${u.name} (${u.short})`).join(", ");

  // --- Rows → bill drafts ------------------------------------------------------
  const drafts = new Map<string, Draft>();
  // A bill-level value: the first one given wins, a different one later is a mistake.
  const same = (d: Draft, key: "date" | "customerName" | "phone" | "paidRaw" | "methodRaw" | "recordRaw" | "notes", v: string, label: string, line: number, eq = (a: string, b: string) => low(a) === low(b)) => {
    if (!v) return;
    const had = d[key];
    if (had === undefined) d[key] = v;
    else if (!eq(had, v)) fail(line, `Old bill ${d.oldBillNo} has ${label} "${had}" on an earlier row and "${v}" here. A bill has one ${label}.`);
  };

  for (const row of filled) {
    const { line, cells } = row;
    const billNo = get(cells, "old_bill_no");
    if (!billNo) {
      fail(line, "old_bill_no is empty — every row needs the number of the paper bill it belongs to.");
      continue;
    }
    if (billNo.length > 40) {
      fail(line, "old_bill_no is longer than 40 characters.");
      continue;
    }
    const key = low(billNo);
    let d = drafts.get(key);
    if (!d) drafts.set(key, (d = { oldBillNo: billNo, lines: [], items: [] }));
    d.lines.push(line);
    result(line);

    // Bill-level details.
    const dateRaw = col.has("date") ? (cells[col.get("date")!] ?? "").trim() : "";
    if (dateRaw) {
      const iso = parseBillDate(dateRaw);
      if (!iso) fail(line, `"${tidy(dateRaw)}" isn't a date. Write it like 15/03/2026 or 2026-03-15.`);
      else if (iso > catalog.today) fail(line, `The date ${iso} is in the future.`);
      else same(d, "date", iso, "date", line);
    }
    const customer = get(cells, "customer");
    if (customer.length > 80) fail(line, "The customer name is longer than 80 characters.");
    else same(d, "customerName", customer, "customer", line);
    same(d, "phone", get(cells, "phone"), "phone", line, (a, b) => digits(a) === digits(b));
    same(d, "paidRaw", get(cells, "paid_rs"), "paid amount", line, (a, b) => parseNumber(a) === parseNumber(b));
    same(d, "methodRaw", get(cells, "paid_by"), "paid_by", line);
    same(d, "recordRaw", get(cells, "record_only"), "record_only", line);
    const notes = get(cells, "notes");
    if (notes.length > 500) fail(line, "notes is longer than 500 characters.");
    else same(d, "notes", notes, "note", line, (a, b) => a === b);

    // The item.
    const code = get(cells, "product_code");
    const item = get(cells, "item");
    const colorName = get(cells, "color");
    const qty = parseNumber(get(cells, "qty"));
    const rate = parseNumber(get(cells, "rate_rs"));
    if (!code && !item) {
      fail(line, "Say what was sold: a product_code, or the item's name in the item column.");
      continue;
    }
    if (qty === null || !Number.isFinite(qty) || qty <= 0) {
      fail(line, qty === null ? "qty is empty." : `qty "${get(cells, "qty")}" must be a number more than zero.`);
      continue;
    }
    if (rate === null || !Number.isFinite(rate) || rate < 0) {
      fail(line, rate === null ? "rate_rs is empty (write 0 for a free item)." : `rate_rs "${get(cells, "rate_rs")}" must be a number, 0 or more.`);
      continue;
    }
    const qtyMilli = toMilli(qty);
    const ratePaisa = rupeesToPaisa(rate);
    const product = code ? productByCode.get(low(code)) : undefined;

    if (product) {
      const unit: Unit = { name: product.unit, short: product.unit, decimals: product.unitDecimals };
      const qe = qtyError(qtyMilli, unit);
      if (qe) {
        fail(line, `${product.code}: ${qe}`);
        continue;
      }
      let colorId: string | null = null;
      if (colorName) {
        const c = product.colors.find((x) => low(x.name) === low(colorName));
        if (!c) {
          fail(
            line,
            product.colors.length
              ? `${product.code} doesn't come in "${colorName}". Its colors: ${product.colors.map((x) => x.name).join(", ")}.`
              : `${product.code} has no colors — leave the color column empty.`
          );
          continue;
        }
        colorId = c.id;
      }
      d.items.push({ line, productId: product.id, description: null, unit: product.unit, qtyMilli, colorId, ratePaisa, unitCostPaisa: product.costPaisa });
    } else {
      // A free-text line: the item's name, or the unknown code itself.
      const description = (item || code).slice(0, 120);
      if (code) note(line, `Code "${code}" isn't a product — saved as a free-text line "${description}".`);
      const unitRaw = get(cells, "unit");
      const unit = unitRaw ? unitByName.get(low(unitRaw)) : PIECE;
      if (!unit) {
        fail(line, `Unit "${unitRaw}" isn't one of your units: ${unitList}.`);
        continue;
      }
      const qe = qtyError(qtyMilli, unit);
      if (qe) {
        fail(line, `${description}: ${qe}`);
        continue;
      }
      d.items.push({ line, productId: null, description, unit: unit.short, qtyMilli, colorId: null, ratePaisa, unitCostPaisa: 0 });
    }
  }

  // --- Customers ---------------------------------------------------------------
  const byName = new Map<string, BillCatalog["customers"]>();
  for (const c of catalog.customers) {
    const k = low(c.name.trim().replace(/\s+/g, " "));
    byName.set(k, [...(byName.get(k) ?? []), c]);
  }
  const newCustomers = new Map<string, { name: string; phone: string | null }>();

  // --- Drafts → bills ----------------------------------------------------------
  const bills: PlannedBill[] = [];
  let skippedBills = 0;
  for (const d of drafts.values()) {
    const first = d.lines[0];
    const anyError = () => d.lines.some((l) => results.get(l)?.status === "error");

    const already = catalog.existingOldBills[low(d.oldBillNo)];
    if (already !== undefined) {
      skippedBills++;
      for (const l of d.lines) {
        const r = result(l);
        r.status = "skip";
        r.messages = [`Old bill ${d.oldBillNo} is already entered (bill #${already}) — skipped.`];
      }
      continue;
    }

    // "No date" only when no row tried to give one (a bad date already said so).
    if (!d.date && !anyError()) fail(first, `Old bill ${d.oldBillNo} has no date.`);
    if (!d.customerName && !anyError()) fail(first, `Old bill ${d.oldBillNo} has no customer.`);

    // Which customer: by phone when one is given and matches, else by name.
    let customer: CustomerRef | null = null;
    let isNewCustomer = false;
    if (d.customerName) {
      const k = low(d.customerName);
      const phone = digits(d.phone);
      const named = byName.get(k) ?? [];
      const byPhone = phone ? named.filter((c) => digits(c.phone) === phone) : [];
      if (byPhone.length === 1) customer = { id: byPhone[0].id };
      else if (named.length === 1) customer = { id: named[0].id };
      else if (named.length > 1) {
        fail(first, `${named.length} customers are named "${d.customerName}". Add their phone number in the phone column so the right one is used.`);
      } else {
        const had = newCustomers.get(k);
        if (!had) newCustomers.set(k, { name: d.customerName, phone: d.phone || null });
        customer = { create: had?.name ?? d.customerName, phone: had?.phone ?? (d.phone || null) };
        isNewCustomer = true;
      }
    }

    const record = parseYesNo(d.recordRaw ?? "");
    if (record === "bad") fail(first, `record_only "${d.recordRaw}" should be yes or no.`);
    const recordOnly = record === true;

    const paid = parseNumber(d.paidRaw ?? "");
    let paidPaisa = 0;
    if (paid !== null) {
      if (!Number.isFinite(paid) || paid < 0) fail(first, `paid_rs "${d.paidRaw}" must be a number, 0 or more.`);
      else paidPaisa = rupeesToPaisa(paid);
    }
    const m = parseMethod(d.methodRaw ?? "");
    let method: "CASH" | "ONLINE" | null = null;
    if (m === "bad") fail(first, `paid_by "${d.methodRaw}" should be cash or online (bank).`);
    else if (m === "CHEQUE") {
      fail(first, "Cheque payments can't come from a file — each cheque needs its number and bank. Leave paid_rs empty and add the cheque on the bill afterwards.");
    } else if (paidPaisa > 0) method = m ?? "CASH";

    const totalPaisa = d.items.reduce((s, it) => s + lineAmount(it.qtyMilli, it.ratePaisa), 0);
    if (recordOnly && paidPaisa > 0) {
      fail(first, `Old bill ${d.oldBillNo} is record only, so it takes no payment. Clear paid_rs, or set record_only to no.`);
    }
    if (paidPaisa > totalPaisa && d.items.length === d.lines.length) {
      fail(first, `Old bill ${d.oldBillNo}: paid (Rs ${paidPaisa / 100}) is more than the bill total (Rs ${totalPaisa / 100}).`);
    }

    // The walk-in has no account to owe on, the same as on a bill typed by hand.
    const foundId = customer && "id" in customer ? customer.id : null;
    const walkIn = catalog.customers.some((c) => c.id === foundId && c.isCashCustomer);
    if (!recordOnly && !anyError() && cashSaleError(walkIn, totalPaisa - paidPaisa)) {
      fail(first, `Old bill ${d.oldBillNo} is a Cash Sale (walk-in), so it must be paid in full: ${formatPKR(totalPaisa - paidPaisa)} is unpaid. Fix paid_rs, write the customer's name, or set record_only to yes.`);
    }

    if (anyError() || !customer || !d.date) {
      // Every row of a bill with a problem waits for the fix, so a bill is never
      // imported with some of its items missing.
      for (const l of d.lines) {
        const r = result(l);
        if (r.status !== "error") {
          r.status = "error";
          r.messages = [`Another row of old bill ${d.oldBillNo} has a problem.`];
        }
      }
      continue;
    }

    if (isNewCustomer && "create" in customer) note(first, `New customer "${customer.create}" will be added.`);
    bills.push({
      oldBillNo: d.oldBillNo,
      lines: d.lines,
      date: d.date,
      customer,
      customerName: d.customerName!,
      items: d.items,
      totalPaisa,
      paidPaisa: recordOnly ? 0 : paidPaisa,
      method: recordOnly ? null : method,
      recordOnly,
      notes: d.notes || null,
    });
  }

  // A customer kept only by bills that later broke: drop it from the list.
  const usedNew = new Set(bills.flatMap((b) => ("create" in b.customer ? [low(b.customer.create)] : [])));
  for (const k of [...newCustomers.keys()]) if (!usedNew.has(k)) newCustomers.delete(k);

  const rows = [...results.values()].sort((a, b) => a.line - b.line);
  const errorRows = rows.filter((r) => r.status === "error").length;
  const skippedRows = rows.filter((r) => r.status === "skip").length;
  const counting = bills.filter((b) => !b.recordOnly);
  return {
    fileErrors,
    ignoredColumns,
    rows,
    bills,
    newCustomers: [...newCustomers.values()].map((c) => c.name),
    summary: {
      rows: rows.length,
      bills: bills.length,
      skippedRows,
      errorRows,
      skippedBills,
      recordOnlyBills: bills.length - counting.length,
      freeTextLines: bills.reduce((s, b) => s + b.items.filter((i) => !i.productId).length, 0),
      totalPaisa: counting.reduce((s, b) => s + b.totalPaisa, 0),
      paidPaisa: counting.reduce((s, b) => s + b.paidPaisa, 0),
    },
    canImport: bills.length > 0 && errorRows === 0,
  };
}

function emptyPlan(fileErrors: string[], ignoredColumns: string[], rows: number): BillImportPlan {
  return {
    fileErrors,
    ignoredColumns,
    rows: [],
    bills: [],
    newCustomers: [],
    summary: { rows, bills: 0, skippedRows: 0, errorRows: 0, skippedBills: 0, recordOnlyBills: 0, freeTextLines: 0, totalPaisa: 0, paidPaisa: 0 },
    canImport: false,
  };
}

// ---------------------------------------------------------------------------
// The downloadable template
// ---------------------------------------------------------------------------

type OutSheet = { sheet: string; data: (string | number | null)[][]; columns?: { width: number }[]; stickyRowsCount?: number };

/**
 * The template: the "Old bills" sheet has ONLY the header row (examples left there
 * would be imported as real bills); examples live on "How to fill".
 */
export function billTemplateSheets(units: { name: string; short: string; decimals: boolean }[], productSample: { code: string; label: string }[]): OutSheet[] {
  const h = BILL_TEMPLATE_HEADERS;
  const row = (v: Partial<Record<BillField, string>>) => h.map((f) => v[f] ?? "");
  const code = productSample[0]?.code ?? "PRD-0001";
  const howTo: (string | null)[][] = [
    ["How to fill the Old bills sheet"],
    [],
    ["• One row per item. Rows with the same old_bill_no are one bill."],
    ["• Required: old_bill_no, date, customer, qty, rate_rs — and either product_code or item."],
    ["• date: like 15/03/2026 (day first) or 2026-03-15. A date-formatted Excel cell is fine too."],
    ["• customer: written the same way every time. A customer not in the app yet is added for you."],
    ["• phone: only needed when two customers have the same name, or for a new customer."],
    ["• product_code: the code from Products (PRD-0001). Without a code, or with a code that doesn't match, the line is saved as free text from the item column."],
    ["• color and unit are optional. unit is only used for free-text lines (pcs if empty)."],
    ["• paid_rs and paid_by: what the customer paid on that bill — once per bill. paid_by is cash or online. Cheques can't be imported."],
    ["• record_only: yes = keep the bill for reference only, it counts in no balance, cash or report. Empty or no = it counts."],
    ["• Old bills never change stock. A bill number already entered is skipped, so you can upload the same file again after fixing problems."],
    ["• Leave the first row (the column names) as it is."],
    [],
    ["Example rows (copy the pattern to the Old bills sheet — these are not imported):"],
    h,
    row({ old_bill_no: "1501", date: "15/03/2026", customer: "Ahmed Traders", phone: "0300-1234567", product_code: code, qty: "2", rate_rs: "9500", paid_rs: "10000", paid_by: "cash" }),
    row({ old_bill_no: "1501", item: "Cutting wheel 4 inch", unit: "pcs", qty: "10", rate_rs: "120" }),
    row({ old_bill_no: "1502", date: "16/03/2026", customer: "Bilal Hardware", item: "Welding rod", unit: "pcs", qty: "50", rate_rs: "35", record_only: "yes", notes: "From the 2025 register" }),
  ];
  const longest = Math.max(units.length, productSample.length);
  const lists: (string | null)[][] = [["Units", "Decimals?", "", "Product code", "Product"]];
  for (let i = 0; i < longest; i++) {
    const u = units[i];
    const p = productSample[i];
    lists.push([u ? `${u.name} (${u.short})` : null, u ? (u.decimals ? "yes" : "whole only") : null, null, p?.code ?? null, p?.label ?? null]);
  }
  const widths = (...w: number[]) => w.map((width) => ({ width }));
  return [
    { sheet: "Old bills", data: [h], columns: widths(12, 12, 22, 14, 14, 26, 10, 8, 8, 10, 10, 10, 11, 24), stickyRowsCount: 1 },
    { sheet: "How to fill", data: howTo, columns: widths(12, 12, 22, 14, 14, 26, 10, 8, 8, 10, 10, 10, 11, 24) },
    { sheet: "Your lists", data: lists, columns: widths(20, 12, 3, 14, 44), stickyRowsCount: 1 },
  ];
}
