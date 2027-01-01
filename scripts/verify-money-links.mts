/**
 * Is every rupee that should move Cash or Bank actually in Cash & Bank?
 *
 *   npx tsx scripts/verify-money-links.mts
 *
 * READ ONLY (one READ ONLY transaction, nothing is written). Works on whatever
 * database DATABASE_URL points at.
 *
 * For each kind of record that takes or pays money, it works out what Cash &
 * Bank should show from the records themselves, and compares that with the
 * money movements actually saved:
 *
 *   bills (cash/online payments)      vs SALE_RECEIPT + bill VOID_REVERSAL
 *   cleared cheques                   vs CHEQUE_CLEAR (and refunds of cleared cheques on voided bills)
 *   customer lump-sum payments        vs CUSTOMER_PAYMENT
 *   outside items paid on a bill      vs movements linked to that bill
 *   purchases paid on the spot        vs movements linked to the purchase
 *   supplier payments                 vs movements linked to the payment
 *   expenses                          vs EXPENSE
 *   returns refunded in cash          vs REFUND
 *
 * Drawings, transfers and opening/adjust entries have no other record behind
 * them, so they are listed, not checked. Exit code 1 when anything is off.
 */
import "dotenv/config";
import pg from "pg";
import { lineAmount } from "../src/lib/qty.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const host = new URL(url).hostname;
const local = ["localhost", "127.0.0.1", "::1"].includes(host);
const c = new pg.Client({ connectionString: url, ...(local ? {} : { ssl: { rejectUnauthorized: false } }) });
await c.connect();
await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
const rows = async <T,>(sql: string): Promise<T[]> => (await c.query(sql)).rows as T[];
const n = (v: unknown) => Number(v ?? 0);
const rs = (p: number) => `Rs ${(p / 100).toLocaleString("en-PK", { minimumFractionDigits: 2 })}`;

let failures = 0;
const report: string[] = [];
function check(name: string, expected: number, actual: number, detail: string[] = []) {
  const ok = expected === actual && detail.length === 0;
  if (!ok) failures++;
  report.push(`${ok ? "OK  " : "FAIL"}  ${name}: expected ${rs(expected)}, in Cash & Bank ${rs(actual)}`);
  for (const d of detail.slice(0, 15)) report.push(`        - ${d}`);
  if (detail.length > 15) report.push(`        … and ${detail.length - 15} more`);
}

type Mv = { type: string; amountPaisa: number; note: string | null; purchaseId: string | null; supplierEntryId: string | null; expenseId: string | null; invoiceId: string | null };
const mv = (await rows<Mv>(`select type, "amountPaisa", note, "purchaseId", "supplierEntryId", "expenseId", "invoiceId" from "MoneyMovement"`)).map((m) => ({ ...m, amountPaisa: n(m.amountPaisa) }));
const sum = (xs: Mv[]) => xs.reduce((s, m) => s + m.amountPaisa, 0);
const isChequeRefund = (m: Mv) => m.type === "VOID_REVERSAL" && !m.purchaseId && (m.note ?? "").includes("refund of cleared cheque");

// --- 1. Bills ---------------------------------------------------------------
// Cash/online taken on a bill stays in Cash & Bank unless the bill is voided
// (the void reverses it). Edits reverse and re-take, so only the net counts.
const billPaid = await rows<{ s: string }>(`
  select coalesce(sum(p."amountPaisa"),0) s from "InvoicePayment" p join "Invoice" i on i.id = p."invoiceId"
  where p.method in ('CASH','ONLINE') and i.status <> 'VOIDED'`);
const billMv = mv.filter((m) => !m.purchaseId && !m.invoiceId && (m.type === "SALE_RECEIPT" || (m.type === "VOID_REVERSAL" && !isChequeRefund(m))));
check("Bills — cash and online payments", n(billPaid[0].s), sum(billMv));

// --- 1b. Outside items paid for on the bill (2027-01-01) ----------------------
// Checked bill by bill: qty × cost of every ticked custom line, nothing if voided.
const outside = await rows<{ id: string; number: number; status: string; qtyMilli: number; unitCostPaisa: number }>(`
  select i.id, i.number, i.status, it."qtyMilli", it."unitCostPaisa" from "InvoiceItem" it join "Invoice" i on i.id = it."invoiceId"
  where it."costPaidFromId" is not null and it."productId" is null`);
const outsideBills = new Map<string, { number: number | null; expected: number }>();
for (const m of mv) if (m.invoiceId) outsideBills.set(m.invoiceId, { number: null, expected: 0 });
for (const o of outside) {
  const b = outsideBills.get(o.id) ?? { number: null, expected: 0 };
  outsideBills.set(o.id, { number: o.number, expected: b.expected - (o.status === "ACTIVE" ? lineAmount(n(o.qtyMilli), n(o.unitCostPaisa)) : 0) });
}
const oBad = [...outsideBills].flatMap(([id, b]) => {
  const found = sum(mv.filter((m) => m.invoiceId === id));
  return found === b.expected ? [] : [`Bill #${b.number ?? id}: expected ${rs(b.expected)}, found ${rs(found)}`];
});
check("Outside items paid for on bills", [...outsideBills.values()].reduce((s, b) => s + b.expected, 0), sum(mv.filter((m) => m.invoiceId)), oBad);

// --- 2. Cheques -------------------------------------------------------------
const cleared = await rows<{ s: string }>(`
  select coalesce(sum(case when direction='RECEIVED' then "amountPaisa" else -"amountPaisa" end),0) s
  from "Cheque" where status='CLEARED'`);
check("Cheques — cleared", n(cleared[0].s), sum(mv.filter((m) => m.type === "CHEQUE_CLEAR")));
// A cleared cheque on a bill that was later voided is paid back.
const refunded = await rows<{ s: string }>(`
  select coalesce(sum(ch."amountPaisa"),0) s from "InvoicePayment" p
  join "Invoice" i on i.id = p."invoiceId" join "Cheque" ch on ch.id = p."chequeId"
  where i.status='VOIDED' and ch.status='CLEARED'`);
check("Cheques — cleared cheques paid back on voided bills", -n(refunded[0].s), sum(mv.filter(isChequeRefund)));

// --- 3. Customer lump-sum payments -------------------------------------------
const custPaid = await rows<{ s: string }>(`
  select coalesce(sum("amountPaisa"),0) s from "Payment" where method in ('CASH','ONLINE') and "reversedAt" is null`);
check("Customer payments (not reversed)", n(custPaid[0].s), sum(mv.filter((m) => m.type === "CUSTOMER_PAYMENT")));

// --- 4. Purchases paid on the spot ---------------------------------------------
// Checked one by one: every movement carries the purchase it belongs to.
const purchases = await rows<{ id: string; number: number; status: string; onCredit: boolean; paidFrom: string | null; extras: string }>(`
  select id, number, status, "onCredit", "paidFrom",
    ("freightPaisa" + "dutyPaisa" + "clearingPaisa" + "transportPaisa") extras from "Purchase"`);
const pItems = await rows<{ purchaseId: string; qtyMilli: number; supplierUnitCostPaisa: number }>(
  `select "purchaseId", "qtyMilli", "supplierUnitCostPaisa" from "PurchaseItem"`
);
// Purchases entered before "Paid by" existed have no paidFrom. The app took no
// money for them at all (only credit purchases did anything), so if the shop
// paid cash, Cash & Bank never saw it. Listed as a warning, not checked.
const unlinkedPurchaseNote = (num: number) =>
  mv.filter((m) => !m.purchaseId && (m.note ?? "").startsWith(`Purchase #${num} `) && m.type === "SUPPLIER_PAYMENT");
let pExp = 0, pAct = 0;
const pBad: string[] = [];
const legacy: string[] = [];
for (const p of purchases) {
  const value = pItems.filter((i) => i.purchaseId === p.id).reduce((s, i) => s + lineAmount(n(i.qtyMilli), n(i.supplierUnitCostPaisa)), 0);
  if (p.status === "ACTIVE" && !p.onCredit && !p.paidFrom) {
    const found = sum(mv.filter((m) => m.purchaseId === p.id)) + sum(unlinkedPurchaseNote(p.number));
    legacy.push(`Purchase #${p.number} ${rs(value + n(p.extras))}: entered before "Paid by"; ${found ? `${rs(found)} found in Cash & Bank` : "nothing taken out of Cash & Bank"}`);
    continue;
  }
  const expected = p.status === "ACTIVE" && !p.onCredit && p.paidFrom ? -(value + n(p.extras)) : 0;
  const actual = sum(mv.filter((m) => m.purchaseId === p.id));
  pExp += expected; pAct += actual;
  if (expected !== actual) pBad.push(`Purchase #${p.number} (${p.status}, ${p.onCredit ? "on credit" : `paid from ${p.paidFrom}`}): expected ${rs(expected)}, found ${rs(actual)}`);
}
const strayPurchase = mv.filter((m) => m.type === "PURCHASE_PAYMENT" && !m.purchaseId && !m.invoiceId);
if (strayPurchase.length) pBad.push(`${strayPurchase.length} purchase payment(s) not linked to any purchase: ${rs(sum(strayPurchase))}`);
check("Purchases paid in cash or bank", pExp, pAct + sum(strayPurchase), pBad);
if (legacy.length) {
  report.push(`WARN  ${legacy.length} purchase(s) not on credit with no "Paid by" (entered before that existed):`);
  for (const l of legacy) report.push(`        - ${l}`);
}

// --- 5. Supplier payments -----------------------------------------------------
const entries = await rows<{ id: string; amountPaisa: number; method: string | null; supplier: string }>(`
  select e.id, e."amountPaisa", e.method, s.name supplier from "SupplierLedgerEntry" e join "Supplier" s on s.id = e."supplierId"
  where e.direction='PAYMENT' and e."purchaseId" is null`);
// Linked payments are checked one by one. Older payments (no linked movement,
// always paid from Cash) are checked as a total against the unlinked supplier
// movements, leaving out the "Purchase #N" ones counted with purchases above.
let sExp = 0, sAct = 0;
const sBad: string[] = [];
const linkedIds = new Set(mv.filter((m) => m.supplierEntryId).map((m) => m.supplierEntryId));
for (const e of entries) {
  const expected = -n(e.amountPaisa);
  sExp += expected;
  if (!linkedIds.has(e.id)) continue;
  const actual = sum(mv.filter((m) => m.supplierEntryId === e.id));
  sAct += actual;
  if (expected !== actual) sBad.push(`Payment to ${e.supplier} ${rs(n(e.amountPaisa))} (${e.method ?? "no method"}): found ${rs(actual)} in Cash & Bank`);
}
const straySupplier = mv.filter((m) => m.type === "SUPPLIER_PAYMENT" && !m.supplierEntryId && !/^Purchase #\d+ /.test(m.note ?? ""));
check("Supplier payments", sExp, sAct + sum(straySupplier), sBad);

// --- 6. Expenses --------------------------------------------------------------
// Personal (owner) money filed on the Expenses page moves as a DRAWING (2026-12-18).
const exp = await rows<{ s: string }>(`select coalesce(sum("amountPaisa"),0) s from "Expense" where "voidedAt" is null and not "personal"`);
const expPersonal = await rows<{ s: string }>(`select coalesce(sum("amountPaisa"),0) s from "Expense" where "voidedAt" is null and "personal"`);
const expBad = (
  await rows<{ category: string; amountPaisa: number; voided: boolean; found: string }>(`
    select e.category, e."amountPaisa", (e."voidedAt" is not null) voided, coalesce(sum(m."amountPaisa"),0) found
    from "Expense" e join "MoneyMovement" m on m."expenseId" = e.id group by e.id`)
)
  .filter((e) => n(e.found) !== (e.voided ? 0 : -n(e.amountPaisa)))
  .map((e) => `${e.category} ${rs(n(e.amountPaisa))}${e.voided ? " (voided)" : ""}: linked movements total ${rs(n(e.found))}`);
check("Expenses (not voided)", -n(exp[0].s), sum(mv.filter((m) => m.type === "EXPENSE")), expBad);
check("Personal money on the Expenses page", -n(expPersonal[0].s), sum(mv.filter((m) => m.type === "DRAWING" && m.expenseId)));

// --- 7. Returns refunded in cash ----------------------------------------------
const refundItems = await rows<{ qtyMilli: number; ratePaisa: number; creditNoteId: string }>(`
  select it."qtyMilli", it."ratePaisa", it."creditNoteId" from "CreditNoteItem" it
  join "CreditNote" cn on cn.id = it."creditNoteId" where cn."refundMethod"='CASH_REFUND'`);
const refundTotal = refundItems.reduce((s, i) => s + lineAmount(n(i.qtyMilli), n(i.ratePaisa)), 0);
check("Returns refunded in cash", -refundTotal, sum(mv.filter((m) => m.type === "REFUND")));

// --- Owner entries, listed only -------------------------------------------------
for (const t of ["DRAWING", "TRANSFER", "ADJUST"]) {
  const xs = mv.filter((m) => m.type === t);
  report.push(`info  ${t}: ${xs.length} movement(s), net ${rs(sum(xs))} (no other record to check against)`);
}
const known = new Set(["SALE_RECEIPT", "VOID_REVERSAL", "CHEQUE_CLEAR", "CUSTOMER_PAYMENT", "PURCHASE_PAYMENT", "SUPPLIER_PAYMENT", "EXPENSE", "REFUND", "DRAWING", "TRANSFER", "ADJUST"]);
const other = mv.filter((m) => !known.has(m.type));
if (other.length) {
  failures++;
  report.push(`FAIL  ${other.length} movement(s) of a type this check does not know: ${[...new Set(other.map((m) => m.type))].join(", ")}`);
}

// Every money account a payment method needs must exist, or that money is skipped.
const kinds = new Set((await rows<{ kind: string }>(`select kind from "MoneyAccount"`)).map((a) => a.kind));
for (const k of ["CASH", "BANK"]) {
  if (!kinds.has(k)) {
    failures++;
    report.push(`FAIL  There is no ${k} account: anything paid by ${k === "CASH" ? "cash" : "bank/online"} is not being recorded.`);
  }
}

await c.query("ROLLBACK");
await c.end();
console.log(`Database: ${host}${new URL(url).pathname}\n`);
console.log(report.join("\n"));
console.log(failures ? `\n${failures} check(s) failed.` : "\nAll money is connected.");
process.exit(failures ? 1 : 0);
