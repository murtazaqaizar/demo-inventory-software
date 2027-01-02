import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { formatPKR } from "@/lib/money";
import { settleBills } from "@/lib/receivables";

// Payable balance to a supplier = charges (purchases on credit) − payments made.
export async function getSupplierBalances(): Promise<Map<string, number>> {
  const grouped = await prisma.supplierLedgerEntry.groupBy({
    by: ["supplierId", "direction"],
    _sum: { amountPaisa: true },
  });
  const map = new Map<string, number>();
  for (const g of grouped) {
    const cur = map.get(g.supplierId) ?? 0;
    const amt = g._sum.amountPaisa ?? 0;
    map.set(g.supplierId, cur + (g.direction === "CHARGE" ? amt : -amt));
  }
  return map;
}

// One supplier's payable, without grouping the whole ledger table the way
// getSupplierBalances does — for pages that only care about a single supplier.
// Takes an optional client so it can be run inside a transaction (the verify
// script does exactly that to check it against the ledger).
export async function getSupplierBalance(
  supplierId: string,
  client: Prisma.TransactionClient = prisma
): Promise<number> {
  const grouped = await client.supplierLedgerEntry.groupBy({
    by: ["direction"],
    _sum: { amountPaisa: true },
    where: { supplierId },
  });
  return grouped.reduce((total, g) => {
    const amt = g._sum.amountPaisa ?? 0;
    return total + (g.direction === "CHARGE" ? amt : -amt);
  }, 0);
}

// Paying a supplier more than is owed leaves the rest with them as an advance.
// Often meant, but also how a typed extra zero looks, so the form asks once (the
// same question as for a customer's payment, see overpaymentWarning).
export function supplierOverpayWarning(name: string, payablePaisa: number, amountPaisa: number): string | null {
  const owed = Math.max(0, payablePaisa);
  if (amountPaisa <= owed) return null;
  return `You owe ${name} ${owed > 0 ? `only ${formatPKR(owed)}` : "nothing"}. ${formatPKR(amountPaisa)} would leave ${formatPKR(amountPaisa - owed)} with them as an advance.`;
}

// Deciding whether a supplier can be deleted outright or must be hidden. A
// supplier with purchases or ledger entries is referenced by payables and by
// landed-cost history, so deleting it would orphan that — hide it instead.
// Same rule as Product and Customer.
export async function supplierHasHistory(
  tx: Prisma.TransactionClient,
  supplierId: string
): Promise<boolean> {
  const [purchases, entries] = await Promise.all([
    tx.purchase.count({ where: { supplierId } }),
    tx.supplierLedgerEntry.count({ where: { supplierId } }),
  ]);
  return purchases + entries > 0;
}

// ---------------------------------------------------------------------------
// Credit purchases: paid / owing per purchase (client request 2026-12-08)
//
// A supplier payment may name the credit purchases it covers. Linked money
// settles its own purchase first; the rest (unlinked payments, and links whose
// purchase no longer owes) is free credit: it settles charges that belong to no
// purchase first (old entries), then the oldest credit purchases. Same rule as
// customer bills — see settleBills in src/lib/receivables.ts.
// ---------------------------------------------------------------------------

export type CreditPurchaseRow = {
  id: string;
  number: number;
  date: Date;
  chargePaisa: number;
  paidPaisa: number;
  owingPaisa: number;
  voided: boolean; // a voided purchase's charge is reversed, so it nets to zero
};

export async function getCreditPurchases(supplierId: string): Promise<CreditPurchaseRow[]> {
  const [entries, allocations] = await Promise.all([
    prisma.supplierLedgerEntry.findMany({
      where: { supplierId },
      select: {
        direction: true,
        amountPaisa: true,
        purchaseId: true,
        purchase: { select: { number: true, date: true, status: true } },
      },
    }),
    prisma.supplierPaymentAllocation.groupBy({
      by: ["purchaseId"],
      where: { entry: { supplierId } },
      _sum: { amountPaisa: true },
    }),
  ]);

  let otherCharges = 0;
  let paidTotal = 0;
  const byPurchase = new Map<string, { id: string; number: number; date: Date; chargePaisa: number; voided: boolean }>();
  for (const e of entries) {
    if (e.direction === "PAYMENT") {
      paidTotal += e.amountPaisa;
    } else if (e.purchaseId && e.purchase) {
      const row = byPurchase.get(e.purchaseId) ?? {
        id: e.purchaseId,
        number: e.purchase.number,
        date: e.purchase.date,
        chargePaisa: 0,
        voided: e.purchase.status === "VOIDED",
      };
      row.chargePaisa += e.amountPaisa;
      byPurchase.set(e.purchaseId, row);
    } else {
      otherCharges += e.amountPaisa;
    }
  }
  const purchases = [...byPurchase.values()].sort((a, b) => a.date.getTime() - b.date.getTime() || a.number - b.number);
  const linked = new Map(allocations.map((a) => [a.purchaseId, a._sum.amountPaisa ?? 0]));
  const { paid } = settleBills(
    otherCharges,
    purchases.map((p) => ({ id: p.id, outstanding: p.chargePaisa })),
    linked,
    paidTotal
  );
  return purchases.map((p) => {
    const paidPaisa = paid.get(p.id) ?? 0;
    return { ...p, paidPaisa, owingPaisa: p.chargePaisa - paidPaisa };
  });
}
