// The accounting rules a bill must pass, kept out of the server actions so
// scripts/verify-accounting.mts can test exactly what ships.
import { formatPKR } from "@/lib/money";
import { isToday } from "@/lib/dates";

// Selling past what is on the shelf makes stock negative (accounting P10). It is
// sometimes real — goods arrived but the purchase is not entered yet — so it is
// allowed, but only for the owner and only with a reason that goes in the log.
export function shortStockError(d: { confirmShortStock: boolean; shortStockReason?: string }, role: string): string | null {
  if (!d.confirmShortStock) return null;
  if (role !== "OWNER") return 'Only the owner can sell more than is in stock. Use what is in stock and add the rest as a "from outside" line.';
  if (!d.shortStockReason) return "Give a reason for selling more than is in stock.";
  return null;
}

// A walk-in Cash Sale has no account to owe money on, so whatever is not paid
// would vanish from what customers owe (accounting P6). Paisa left over from
// rounding (under Rs 1) is allowed.
export function cashSaleError(isCashCustomer: boolean, udhaarPaisa: number): string | null {
  if (!isCashCustomer || udhaarPaisa < 100) return null;
  return `A Cash Sale (walk-in) must be paid in full — ${formatPKR(udhaarPaisa)} is unpaid. To sell on credit, pick the customer (or add them first).`;
}

// Same cash/online payments as before (cheques always count as changed).
export const sameMoney = (
  a: { method: string; amountPaisa: number; chequeId?: string | null; accountId?: string | null }[],
  b: { method: string; amountPaisa: number; accountId?: string | null }[]
) => {
  if (a.some((p) => p.chequeId) || b.some((p) => p.method === "CHEQUE")) return false;
  // The account counts too: moving a payment from UBL 1 to JazzCash is a change.
  const key = (x: { method: string; amountPaisa: number; accountId?: string | null }[]) =>
    x.map((p) => `${p.method}:${p.amountPaisa}:${p.accountId ?? ""}`).sort().join(",");
  return key(a) === key(b);
};

// A bill can be changed freely only on the day it was entered (accounting P1).
// After that it is a document someone may already hold: correct it by
// re-issuing (void + new bill) or with a return.
export function editLockError(bill: { number: number; createdAt: Date }): string | null {
  if (isToday(bill.createdAt)) return null;
  const entered = bill.createdAt.toLocaleDateString("en-PK", { day: "numeric", month: "short", year: "numeric" });
  return `Bill #${bill.number} was entered on ${entered}. Bills can only be changed on the day they are made. Use "Re-issue" (it voids this bill and opens a new one filled in from it), or record a return.`;
}
