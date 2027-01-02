import { Prisma } from "@/generated/prisma/client";
import { formatQtyUnit, lineAmount } from "@/lib/qty";
import { billCredit, itemKey, lineKey, settleReturn } from "@/lib/return-credit";
import { COLOR_FIELDS } from "@/lib/products";
import { type ColorRef } from "@/lib/variants";
import { num } from "@/lib/sql";

type Tx = Prisma.TransactionClient;

// Why a return cannot be recorded against `invoiceId`, or null when it can.
//
// A return linked to a voided bill would credit the customer and restock goods
// that were never charged (the void already put the whole bill back), and one
// linked to another customer's bill would credit the wrong account. A return
// with no bill is fine — it is credited against the customer's balance.
export async function returnBillError(tx: Tx, customerId: string, invoiceId?: string | null): Promise<string | null> {
  if (!invoiceId) return null;
  const bill = await tx.invoice.findUnique({ where: { id: invoiceId }, select: { number: true, status: true, customerId: true } });
  if (!bill) return "Bill not found.";
  if (bill.customerId !== customerId) return `Bill #${bill.number} belongs to a different customer.`;
  if (bill.status === "VOIDED") return `Bill #${bill.number} is voided — its goods are already back in stock and its charge removed.`;
  if (bill.status !== "ACTIVE") return `Bill #${bill.number} is an old bill kept for reference only. It was never charged here, so goods can't be returned against it.`;
  return null;
}

/**
 * What returned goods cost when they were sold, so a return takes back the same
 * cost of goods the sale booked. Today's cost would be wrong whenever a purchase
 * moved the average in between. Goods on the bill that went out at no cost come
 * back at no cost, or the return would show a profit nobody made.
 *
 * Read from the bill the return is against; for goods not on it (or a return
 * with no bill) from this customer's latest bill with the same goods. Custom
 * items are matched by name. Nothing found = not in the map, and the caller
 * falls back to today's cost. Goods that were only a free sample on the bill come
 * back at the cost they were given away at.
 */
export async function soldCosts(
  tx: Tx,
  customerId: string,
  invoiceId: string | null | undefined,
  items: { productIds: string[]; descriptions: string[] }
): Promise<{ byProduct: Map<string, number>; byDescription: Map<string, number> }> {
  const names = [...new Set(items.descriptions.map(itemKey))];
  const productIds = [...new Set(items.productIds)];
  const [products, customs] = await Promise.all([
    productIds.length
      ? tx.$queryRaw<{ key: string; cost: number }[]>`
          SELECT DISTINCT ON (it."productId") it."productId" AS "key", it."unitCostPaisa" AS "cost"
          FROM "InvoiceItem" it
          JOIN "Invoice" i ON i."id" = it."invoiceId"
          WHERE i."customerId" = ${customerId} AND i."status" = 'ACTIVE' AND (it."isSample" = false OR i."id" = ${invoiceId ?? ""})
            AND (it."unitCostPaisa" > 0 OR i."id" = ${invoiceId ?? ""}) AND it."productId" IN (${Prisma.join(productIds)})
          ORDER BY it."productId", (i."id" = ${invoiceId ?? ""}) DESC, it."isSample", (it."unitCostPaisa" > 0) DESC, i."date" DESC, i."number" DESC, it."id"
        `
      : [],
    names.length
      ? tx.$queryRaw<{ key: string; cost: number }[]>`
          SELECT DISTINCT ON (LOWER(TRIM(it."description"))) LOWER(TRIM(it."description")) AS "key", it."unitCostPaisa" AS "cost"
          FROM "InvoiceItem" it
          JOIN "Invoice" i ON i."id" = it."invoiceId"
          WHERE i."customerId" = ${customerId} AND i."status" = 'ACTIVE' AND (it."isSample" = false OR i."id" = ${invoiceId ?? ""})
            AND it."productId" IS NULL AND LOWER(TRIM(it."description")) IN (${Prisma.join(names)})
          ORDER BY LOWER(TRIM(it."description")), (i."id" = ${invoiceId ?? ""}) DESC, it."isSample", i."date" DESC, i."number" DESC, it."id"
        `
      : [],
  ]);
  return {
    byProduct: new Map(products.map((r) => [r.key, r.cost])),
    byDescription: new Map(customs.map((r) => [r.key, r.cost])),
  };
}

export { itemKey };

// Waits for anyone else saving a return or a void for this customer, so two of
// them can't both pass the checks below. Lock the bill first when there is one.
export async function lockCustomer(tx: Tx, customerId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${customerId} FOR NO KEY UPDATE`;
}

// The same for custom items, by name (itemKey).
async function customSoldAndReturned(tx: Tx, customerId: string, names: string[], invoiceId?: string | null) {
  if (names.length === 0) return { sold: new Map<string, number>(), back: new Map<string, number>() };
  const sold = await tx.$queryRaw<{ key: string; qty: number | string }[]>`
    SELECT LOWER(TRIM(it."description")) AS "key", SUM(it."qtyMilli") AS "qty"
    FROM "InvoiceItem" it JOIN "Invoice" i ON i."id" = it."invoiceId"
    WHERE i."customerId" = ${customerId} AND i."status" = 'ACTIVE' AND it."productId" IS NULL
      AND LOWER(TRIM(it."description")) IN (${Prisma.join(names)}) ${invoiceId ? Prisma.sql`AND i."id" = ${invoiceId}` : Prisma.empty}
    GROUP BY 1`;
  const back = await tx.$queryRaw<{ key: string; qty: number | string }[]>`
    SELECT LOWER(TRIM(it."description")) AS "key", SUM(it."qtyMilli") AS "qty"
    FROM "CreditNoteItem" it JOIN "CreditNote" n ON n."id" = it."creditNoteId"
    WHERE n."customerId" = ${customerId} AND it."productId" IS NULL
      AND LOWER(TRIM(it."description")) IN (${Prisma.join(names)}) ${invoiceId ? Prisma.sql`AND n."invoiceId" = ${invoiceId}` : Prisma.empty}
    GROUP BY 1`;
  return { sold: new Map(sold.map((r) => [r.key, num(r.qty)])), back: new Map(back.map((r) => [r.key, num(r.qty)])) };
}

// Thousandths of each product this customer took on bills that still stand, and
// has brought back. With a bill, only that bill and the returns against it.
async function soldAndReturned(tx: Tx, customerId: string, productIds: string[], invoiceId?: string | null) {
  const [sold, back] = await Promise.all([
    tx.invoiceItem.groupBy({
      by: ["productId"],
      where: { productId: { in: productIds }, invoice: { customerId, status: "ACTIVE", ...(invoiceId ? { id: invoiceId } : {}) } },
      _sum: { qtyMilli: true },
    }),
    tx.creditNoteItem.groupBy({
      by: ["productId"],
      where: { productId: { in: productIds }, creditNote: { customerId, ...(invoiceId ? { invoiceId } : {}) } },
      _sum: { qtyMilli: true },
    }),
  ]);
  return {
    sold: new Map(sold.map((r) => [r.productId, r._sum.qtyMilli ?? 0])),
    back: new Map(back.map((r) => [r.productId, r._sum.qtyMilli ?? 0])),
  };
}

// `colorId` left out = the color is not checked.
type ReturnLine = { colorId?: string | null; productId: string | null; description: string | null; name: string; unit: string; qtyMilli: number };

// Is more coming back than was sold?
//
// Against a bill that is certain, so it is refused (`error`). Without a bill the
// goods may have been bought before this system was in use, so it is a question
// for the user (`warning`) and not a refusal. Custom items are checked by name,
// and only when a bill is named. So is the color: 5 Blue sold can't come back as 5
// Red, unless the bill has the goods in no color (sold before the product had them).
export async function returnQtyProblem(
  tx: Tx,
  customerId: string,
  invoiceId: string | null | undefined,
  lines: ReturnLine[]
): Promise<{ error?: string; warning?: string } | null> {
  const wanted = new Map<string, { name: string; unit: string; qty: number; productId: string | null }>();
  for (const l of lines) {
    const key = lineKey(l);
    const w = wanted.get(key) ?? { name: l.name, unit: l.unit, qty: 0, productId: l.productId };
    w.qty += l.qtyMilli;
    wanted.set(key, w);
  }
  const productIds = [...wanted.values()].flatMap((w) => (w.productId ? [w.productId] : []));
  const { sold, back } = await soldAndReturned(tx, customerId, productIds, invoiceId);
  const names = lines.flatMap((l) => (l.productId ? [] : [itemKey(l.description ?? "")]));
  const customs = invoiceId ? await customSoldAndReturned(tx, customerId, [...new Set(names)], invoiceId) : null;

  const over: string[] = [];
  for (const [key, w] of wanted) {
    let had: number;
    let returned: number;
    if (w.productId) {
      had = sold.get(w.productId) ?? 0;
      returned = back.get(w.productId) ?? 0;
    } else {
      if (!customs) continue;
      had = customs.sold.get(key.slice("custom:".length)) ?? 0;
      returned = customs.back.get(key.slice("custom:".length)) ?? 0;
    }
    if (returned + w.qty <= had) continue;
    if (invoiceId && had === 0) {
      over.push(`${w.name} is not on this bill${w.productId ? "" : ": type the name as the bill has it"}.`);
      continue;
    }
    over.push(
      `${w.name}: ${formatQtyUnit(had, w.unit)} sold${returned ? `, ${formatQtyUnit(returned, w.unit)} already returned` : ""}, ${formatQtyUnit(w.qty, w.unit)} coming back now.`
    );
  }
  if (over.length === 0) return invoiceId ? returnColorProblem(tx, invoiceId, lines) : null;
  return invoiceId
    ? { error: `More is coming back than this bill sold. ${over.join(" ")}` }
    : { warning: `More is coming back than this customer's bills show. ${over.join(" ")} Save it only if the goods were bought before this software was in use.` };
}

// Are these goods coming back in another color than the bill sold?
async function returnColorProblem(tx: Tx, invoiceId: string, lines: ReturnLine[]): Promise<{ error: string } | null> {
  const wanted = lines.filter((l) => l.productId && l.colorId);
  if (wanted.length === 0) return null;
  const productId = { in: [...new Set(wanted.map((l) => l.productId!))] };
  const sold = await tx.invoiceItem.groupBy({ by: ["productId", "colorId"], where: { invoiceId, productId }, _sum: { qtyMilli: true } });
  const back = await tx.creditNoteItem.groupBy({ by: ["productId", "colorId"], where: { productId, creditNote: { invoiceId } }, _sum: { qtyMilli: true } });
  const qtyOf = (rows: typeof sold, id: string | null, colorId: string | null) =>
    rows.find((r) => r.productId === id && r.colorId === colorId)?._sum.qtyMilli ?? 0;

  for (const id of productId.in) {
    const now = new Map<string, number>();
    for (const l of wanted) if (l.productId === id) now.set(l.colorId!, (now.get(l.colorId!) ?? 0) + l.qtyMilli);
    // What is beyond each color's own sale must fit in what was sold in no color.
    const beyond = (withNow: boolean) =>
      [...new Set([...now.keys(), ...back.flatMap((r) => (r.productId === id && r.colorId ? [r.colorId] : []))])].reduce(
        (s, c) => s + Math.max(0, qtyOf(back, id, c) + (withNow ? (now.get(c) ?? 0) : 0) - qtyOf(sold, id, c)),
        0
      );
    const after = beyond(true);
    if (after === beyond(false) || after <= qtyOf(sold, id, null) - qtyOf(back, id, null)) continue;
    const line = wanted.find((l) => l.productId === id)!;
    const onBill = sold.filter((r) => r.productId === id && r.colorId);
    const names = new Map((await tx.color.findMany({ where: { id: { in: onBill.map((r) => r.colorId!) } }, select: { id: true, name: true } })).map((c) => [c.id, c.name]));
    return {
      error: `${line.name}: this bill sold ${onBill.map((r) => `${formatQtyUnit(r._sum.qtyMilli ?? 0, line.unit)} ${names.get(r.colorId!) ?? ""}`.trim()).join(", ")}. Pick the color that is on the bill.`,
    };
  }
  return null;
}

/**
 * The lines of a return as they will be saved, and their total (see settleReturn).
 * With no bill there is nothing to compare with: they stay as typed.
 */
export async function settleAgainstBill<L extends { productId: string | null; description: string | null; name: string; qtyMilli: number; ratePaisa: number }>(
  tx: Tx,
  invoiceId: string | null | undefined,
  lines: L[]
): Promise<{ lines: L[]; totalPaisa: number } | { error: string }> {
  if (!invoiceId) return { lines, totalPaisa: lines.reduce((s, l) => s + lineAmount(l.qtyMilli, l.ratePaisa), 0) };
  const bill = await tx.invoice.findUnique({ where: { id: invoiceId }, include: { items: true } });
  if (!bill) return { error: "Bill not found." };
  const back = await tx.creditNoteItem.findMany({
    where: { creditNote: { invoiceId } },
    select: { productId: true, description: true, qtyMilli: true, ratePaisa: true },
  });
  return settleReturn(billCredit(bill, back), lines);
}

/**
 * The colors each product may come back in: its own, and those on the bill. A color
 * is often taken off a product once it is sold out, and its goods can still come
 * back. A product with no colors now has none to pick.
 */
export async function returnableColors(
  db: Tx,
  invoiceId: string | null | undefined,
  productIds: string[]
): Promise<Map<string, ColorRef[]>> {
  const ids = [...new Set(productIds)];
  const own = await db.productColor.findMany({ where: { productId: { in: ids } }, select: { productId: true, color: { select: COLOR_FIELDS } } });
  const sold = invoiceId
    ? await db.invoiceItem.findMany({
        where: { invoiceId, productId: { in: ids }, colorId: { not: null } },
        select: { productId: true, color: { select: COLOR_FIELDS } },
      })
    : [];
  const out = new Map<string, ColorRef[]>();
  for (const r of own) out.set(r.productId, [...(out.get(r.productId) ?? []), r.color]);
  for (const r of sold) {
    const list = r.productId ? out.get(r.productId) : undefined;
    if (list && r.color && !list.some((c) => c.id === r.color!.id)) list.push(r.color);
  }
  return out;
}

// Why a bill cannot be voided because of returns, or null when it can.
//
// A return already put goods back and credited (or refunded) the customer.
// Voiding restocks the WHOLE bill and drops the whole charge, so those goods and
// that credit would count twice. A return saved without a bill counts too when it
// came after this bill and the customer's other bills don't cover it. So does one
// from before this bill, when the bill it was from has been voided since.
export async function returnsBlockingVoid(tx: Tx, bill: { id: string; customerId: string; createdAt: Date }): Promise<string | null> {
  const linked = await tx.creditNote.findMany({ where: { invoiceId: bill.id }, select: { number: true }, orderBy: { number: "asc" } });
  if (linked.length > 0) {
    return `This bill has return ${linked.map((r) => `#${r.number}`).join(", ")} against it. Voiding it would put those goods back into stock and credit the customer twice. Edit the bill instead, or record a return for the rest of the goods.`;
  }

  // Everything on the bill, by product or custom item name.
  const onBill = new Map<string, number>();
  for (const i of await tx.invoiceItem.findMany({ where: { invoiceId: bill.id }, select: { productId: true, description: true, qtyMilli: true } })) {
    onBill.set(lineKey(i), (onBill.get(lineKey(i)) ?? 0) + i.qtyMilli);
  }
  const loose = (
    await tx.creditNoteItem.findMany({
      where: { creditNote: { customerId: bill.customerId, invoiceId: null } },
      select: { productId: true, description: true, creditNote: { select: { number: true, createdAt: true } } },
    })
  ).filter((l) => onBill.has(lineKey(l)));
  if (loose.length === 0) return null;
  // Bills that stood when a return was made and were voided later.
  const voided = await tx.invoice.findMany({
    where: { customerId: bill.customerId, status: "VOIDED", id: { not: bill.id } },
    select: { createdAt: true, voidedAt: true, items: { select: { productId: true, description: true } } },
  });
  const counts = loose.filter(
    (l) =>
      l.creditNote.createdAt > bill.createdAt ||
      voided.some(
        (v) =>
          v.createdAt < l.creditNote.createdAt &&
          v.voidedAt !== null &&
          v.voidedAt > l.creditNote.createdAt &&
          v.items.some((i) => lineKey(i) === lineKey(l))
      )
  );
  if (counts.length === 0) return null;

  const keys = [...new Set(counts.map(lineKey))];
  const isCustom = (k: string) => k.startsWith("custom:");
  const products = await soldAndReturned(tx, bill.customerId, keys.filter((k) => !isCustom(k)));
  const customs = await customSoldAndReturned(tx, bill.customerId, keys.filter(isCustom).map((k) => k.slice("custom:".length)));
  const short = (left: number) => Math.max(0, -left);
  const doubled = new Set<string>();
  for (const k of keys) {
    const { sold, back } = isCustom(k) ? customs : products;
    const id = isCustom(k) ? k.slice("custom:".length) : k;
    const left = (sold.get(id) ?? 0) - (back.get(id) ?? 0);
    if (short(left - onBill.get(k)!) > short(left)) doubled.add(k);
  }
  const numbers = [...new Set(counts.filter((l) => doubled.has(lineKey(l))).map((l) => l.creditNote.number))].sort((a, b) => a - b);
  if (numbers.length === 0) return null;
  return `Goods on this bill already came back on return ${numbers.map((n) => `#${n}`).join(", ")}. Voiding it would put them back into stock and credit the customer twice. Edit the bill instead, or record a return for the rest of the goods.`;
}

/**
 * A walk-in (Cash Sale) has no account of their own: credit put there is never
 * used, and the cash handed back is never recorded. Their refund is always cash.
 */
export function walkInCreditError(isCashCustomer: boolean, refundMethod: string, totalPaisa: number): string | null {
  return isCashCustomer && refundMethod === "CREDIT_TO_ACCOUNT" && totalPaisa > 0
    ? "A Cash Sale (walk-in) has no account to credit. Choose Cash refund, or pick the customer instead."
    : null;
}
