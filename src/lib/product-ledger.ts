// One product's stock ledger (client request 2026-12-02): every movement in and
// out of stock for that product, in date order, with a running balance — the
// "Stock Ledger Report" the shop prints per item.
//
// Stock is already the sum of StockMovement rows (lib/stock), so the ledger is
// those same rows, dated and labelled by the document behind each one. A
// movement has no date of its own: a backdated bill's stock row is dated by the
// bill, a void's reversing row by the day it was voided.

import { prisma } from "@/lib/prisma";
import { PRODUCT_BRAND } from "@/lib/products";

export type ProductLedgerRow = {
  id: string;
  date: Date;
  voucher: string; // "Bill #12", "Purchase #4", "Return #3", "Transfer #2", "Adjustment"
  href: string | null; // the document behind the row, when it has a page
  party: string; // customer / supplier / the adjustment's reason
  location: string;
  color: string | null;
  inMilli: number; // into stock (thousandths), 0 when out
  outMilli: number; // out of stock (thousandths, positive), 0 when in
  balance: number; // running stock after this row (thousandths)
  costPaisa: number; // cost per unit carried on the movement
  ratePaisa: number | null; // selling / credited rate per unit; null = not a sale
};

// A YYYY-MM-DD filter day as the start / end of that day in server time.
const dayStart = (v: string) => new Date(`${v}T00:00:00`);
const dayEnd = (v: string) => new Date(`${v}T23:59:59.999`);

export type LedgerRange = { from?: string; to?: string; colorId?: string; locationId?: string };

export async function buildProductLedger(productId: string, range: LedgerRange = {}) {
  const [ledger] = await buildLedgers([productId], range);
  return ledger ?? null;
}

/**
 * Ledgers for several products at once (the brand / model ledger, client
 * request 2026-12-05): two queries however many products, then one ledger per
 * product, in the order of `productIds`. Unknown ids are skipped.
 */
export async function buildLedgers(productIds: string[], range: LedgerRange = {}) {
  if (productIds.length === 0) return [];
  const products = await prisma.product.findMany({
    where: { id: { in: productIds } },
    include: {
      ...PRODUCT_BRAND,
      category: { select: { name: true, unit: true } },
      colors: { select: { color: { select: { id: true, name: true, hex: true } } } },
    },
  });

  const movements = await prisma.stockMovement.findMany({
    where: {
      productId: { in: productIds },
      ...(range.colorId ? { colorId: range.colorId } : {}),
      ...(range.locationId ? { locationId: range.locationId } : {}),
    },
    include: {
      color: { select: { name: true } },
      location: { select: { name: true } },
      invoice: {
        select: {
          id: true,
          number: true,
          date: true,
          voidedAt: true,
          customer: { select: { name: true, isCashCustomer: true } },
          items: {
            where: { productId: { in: productIds } },
            select: { productId: true, colorId: true, locationId: true, qtyMilli: true, ratePaisa: true, isSample: true },
          },
        },
      },
      purchase: { select: { id: true, number: true, date: true, voidedAt: true, supplier: { select: { name: true } } } },
      creditNote: {
        select: {
          id: true,
          number: true,
          date: true,
          customer: { select: { name: true } },
          items: {
            where: { productId: { in: productIds } },
            select: { productId: true, colorId: true, locationId: true, qtyMilli: true, ratePaisa: true },
          },
        },
      },
      transfer: { select: { id: true, number: true, createdAt: true } },
    },
  });

  type Line = {
    productId: string | null;
    colorId: string | null;
    locationId: string;
    qtyMilli: number;
    ratePaisa: number;
    isSample?: boolean;
  };
  // The document line this movement came from: same color, location and
  // quantity first, then same color, then any line of this product.
  const lineFor = (
    all: Line[],
    m: { productId: string; colorId: string | null; locationId: string },
    qtyMilli: number,
    sample?: boolean
  ) => {
    const lines = all.filter((l) => l.productId === m.productId);
    return lines.find(
      (l) =>
        l.colorId === m.colorId &&
        l.locationId === m.locationId &&
        l.qtyMilli === qtyMilli &&
        (sample === undefined || !!l.isSample === sample)
    ) ??
      lines.find((l) => l.colorId === m.colorId) ??
      lines[0];
  };

  const all = movements.map((m) => {
    const qty = Math.abs(m.qtyMilli);
    let date = m.createdAt;
    let voucher = "Adjustment";
    let href: string | null = null;
    let party = m.reason ?? "";
    let ratePaisa: number | null = null;

    if (m.invoice) {
      const inv = m.invoice;
      const who = inv.customer.isCashCustomer ? "Cash Sale" : inv.customer.name;
      href = `/billing/${inv.id}/print`;
      party = who;
      if (m.type === "SALE_OUT" || m.type === "SAMPLE_OUT") {
        date = inv.date;
        voucher = `Bill #${inv.number}`;
        const sample = m.type === "SAMPLE_OUT";
        ratePaisa = sample ? 0 : (lineFor(inv.items, m, qty, false)?.ratePaisa ?? null);
        if (sample) party = `${who} (free sample)`;
      } else {
        // The reversing row written when the bill was voided.
        date = inv.voidedAt ?? m.createdAt;
        voucher = `Bill #${inv.number} voided`;
      }
    } else if (m.purchase) {
      const p = m.purchase;
      href = `/purchases/${p.id}`;
      if (m.type === "PURCHASE_IN") {
        date = p.date;
        voucher = `Purchase #${p.number}`;
      } else {
        // The reversing row written when the purchase was voided.
        date = p.voidedAt ?? m.createdAt;
        voucher = `Purchase #${p.number} voided`;
      }
      party = p.supplier?.name ?? "—";
    } else if (m.creditNote) {
      const cn = m.creditNote;
      date = cn.date;
      voucher = `Return #${cn.number}`;
      party = cn.customer.name;
      ratePaisa = lineFor(cn.items, m, qty)?.ratePaisa ?? null;
    } else if (m.transfer) {
      date = m.transfer.createdAt;
      voucher = `Transfer #${m.transfer.number}`;
      href = `/transfers/${m.transfer.id}`;
      // reason is "Transfer #3 to Godown" — the voucher already says the number.
      const rest = party.replace(/^Transfer #\d+\s*/, "");
      party = rest ? rest[0].toUpperCase() + rest.slice(1) : party;
    } else if (m.type === "RETURN_IN") {
      voucher = "Return";
    } else if (m.type === "SAMPLE_OUT") {
      voucher = "Sample";
    } else if (m.type === "PURCHASE_IN") {
      voucher = "Purchase";
    }

    return {
      id: m.id,
      productId: m.productId,
      date,
      createdAt: m.createdAt,
      voucher,
      href,
      party,
      location: m.location.name,
      color: m.color?.name ?? null,
      delta: m.qtyMilli,
      costPaisa: m.unitCostPaisa,
      ratePaisa,
    };
  });
  all.sort((a, b) => a.date.getTime() - b.date.getTime() || a.createdAt.getTime() - b.createdAt.getTime());

  const fromDate = range.from ? dayStart(range.from) : null;
  const toDate = range.to ? dayEnd(range.to) : null;

  const byId = new Map(products.map((p) => [p.id, p]));
  return productIds.flatMap((id) => {
    const product = byId.get(id);
    if (!product) return [];
    return [ledgerOf(product, all.filter((r) => r.productId === id), fromDate, toDate)];
  });
}

type LedgerMovement = {
  id: string;
  date: Date;
  voucher: string;
  href: string | null;
  party: string;
  location: string;
  color: string | null;
  delta: number;
  costPaisa: number;
  ratePaisa: number | null;
};

// One product's rows (already in date order) folded into the ledger.
function ledgerOf<P>(product: P, all: LedgerMovement[], fromDate: Date | null, toDate: Date | null) {
  // Balance brought forward = everything before `from`.
  let opening = 0;
  let totalIn = 0;
  let totalOut = 0;
  const kept: typeof all = [];
  for (const r of all) {
    if (fromDate && r.date < fromDate) opening += r.delta;
    else if (!toDate || r.date <= toDate) kept.push(r);
  }
  let running = opening;
  const rows: ProductLedgerRow[] = kept.map((r) => {
    running += r.delta;
    const inMilli = r.delta > 0 ? r.delta : 0;
    const outMilli = r.delta < 0 ? -r.delta : 0;
    totalIn += inMilli;
    totalOut += outMilli;
    return {
      id: r.id,
      date: r.date,
      voucher: r.voucher,
      href: r.href,
      party: r.party,
      location: r.location,
      color: r.color,
      inMilli,
      outMilli,
      balance: running,
      costPaisa: r.costPaisa,
      ratePaisa: r.ratePaisa,
    };
  });

  return { product, opening, rows, closing: running, totalIn, totalOut, fromDate, toDate };
}
