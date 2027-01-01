// What a bill writes beyond its own row: stock movements, last-price memory,
// cheques, money movements and payment rows. Creating, editing and voiding a
// bill all touch the same things, so they live here once.
//
// Every helper writes a FIXED number of statements — never one per line or per
// payment. Each statement is a network round-trip to hosted Postgres, and a
// per-row loop is what pushed the purchase transaction past Prisma's 5s
// interactive-transaction limit (P2028, see guide/DEBUG_LOG.md). A ten-line
// bill must cost the same as a two-line one.

import { closedPeriodError } from "@/lib/period";
import { itemKey, lockCustomer, returnsBlockingVoid } from "@/lib/returns";
import { accountIdOrThrow, MissingMoneyAccountError } from "@/lib/money-accounts";
import { isToday } from "@/lib/dates";
import { reverseOutsideCosts } from "@/lib/outside-cost";
import { formatQtyUnit } from "@/lib/qty";
import { Prisma } from "@/generated/prisma/client";
import type { PaymentMethod } from "@/generated/prisma/enums";

type Tx = Prisma.TransactionClient;

// A stock line has a productId. A CUSTOM line (goods bought from outside for this
// customer) has productId null and a description; it never touches stock or the
// last-price memory, and its unitCostPaisa is whatever cost the user typed (0 = none).
export type SaleLine = {
  productId: string | null;
  description: string | null;
  unit: string; // the unit's short label ("m"), snapshotted for printing
  qtyMilli: number; // thousandths of the unit
  colorId: string | null; // color variant sold, when the product has colors
  ratePaisa: number; // per one unit
  unitCostPaisa: number; // per one unit
  isSample: boolean;
  // Custom lines only: the account that paid for the goods (see outside-cost.ts).
  costPaidFromId?: string | null;
};

type StockLine = SaleLine & { productId: string };
const stockLines = (lines: SaleLine[]) => lines.filter((l): l is StockLine => l.productId !== null);

export type PaymentInput = {
  method: PaymentMethod;
  amountPaisa: number;
  // The account picked on the form; null/blank = the main one of that kind.
  accountId?: string | null;
  chequeNumber?: string;
  chequeBank?: string;
  chequeDate?: string;
};

export type ExistingPayment = {
  id: string;
  method: PaymentMethod;
  amountPaisa: number;
  chequeId: string | null;
  accountId?: string | null; // null on rows from before accounts were picked
};

// Both money accounts in one query. This used to be looked up inside the
// payment loop, so a three-payment bill read the same row three times.
export async function getMoneyAccountIds(tx: Tx): Promise<Map<string, string>> {
  const accounts = await tx.moneyAccount.findMany({ where: { kind: { in: ["CASH", "BANK"] } }, orderBy: { createdAt: "asc" } });
  const map = new Map<string, string>();
  for (const a of accounts) if (!map.has(a.kind)) map.set(a.kind, a.id);
  return map;
}

const accountKindFor = (method: PaymentMethod) => (method === "CASH" ? "CASH" : "BANK");

// Stock going out for a bill: sales and free samples both leave the shelf, and
// both carry their cost so profit stays honest (features 4 and 18).
// A movement carries no date of its own: stock is the running sum of every
// delta, and the cost side of a sale is read from the invoice line, dated by the
// bill. So a backdated bill needs nothing here — `createdAt` stays honest about
// when the row was written.
//
// `locationId`: where the stock leaves from (client C — Shop, Warehouse…). The
// bill's lines are stored with the same location, so a void puts it back there.
export async function writeSaleStock(tx: Tx, invoiceId: string, lines: SaleLine[], locationId: string) {
  const stocked = stockLines(lines);
  if (stocked.length === 0) return;
  await tx.stockMovement.createMany({
    data: stocked.map((l) => ({
      productId: l.productId,
      type: l.isSample ? ("SAMPLE_OUT" as const) : ("SALE_OUT" as const),
      qtyMilli: -l.qtyMilli,
      colorId: l.colorId,
      locationId,
      unitCostPaisa: l.unitCostPaisa,
      reason: l.isSample ? "Free sample / bonus" : "Sale",
      invoiceId,
    })),
  });
}

// Last-price memory (feature 14), worked out again from the customer's bills: the
// rate on their latest bill that still stands. So a voided or moved bill takes its
// rate with it, and a bill typed in for an earlier day doesn't replace a newer
// one. Call it after the bill is saved, with every product it has (or had).
// Samples are excluded — a free line must not become the customer's remembered
// price — and so are old paper bills and the walk-in cash customer, who has no
// price history. Two statements at most, whatever the number of lines.
export async function refreshLastPrices(tx: Tx, customerId: string, products: (string | null)[]) {
  const productIds = [...new Set(products.filter((id): id is string => id !== null))];
  if (productIds.length === 0) return;
  // A product can appear on more than one line of a bill; the last one entered wins.
  const kept = await tx.$queryRaw<{ productId: string }[]>`
    INSERT INTO "CustomerProductPrice" ("id", "customerId", "productId", "lastRatePaisa", "updatedAt")
    SELECT gen_random_uuid()::text, x."customerId", x."productId", x."ratePaisa", ${new Date()}
    FROM (
      SELECT DISTINCT ON (it."productId") it."productId", it."ratePaisa", i."customerId"
      FROM "InvoiceItem" it
      JOIN "Invoice" i ON i."id" = it."invoiceId"
      JOIN "Customer" c ON c."id" = i."customerId"
      WHERE i."customerId" = ${customerId} AND c."isCashCustomer" = false
        AND i."status" = 'ACTIVE' AND i."isOld" = false AND it."isSample" = false
        AND it."productId" IN (${Prisma.join(productIds)})
      ORDER BY it."productId", i."date" DESC, i."number" DESC, it."id" COLLATE "C" DESC
    ) x
    ON CONFLICT ("customerId", "productId")
    DO UPDATE SET "lastRatePaisa" = EXCLUDED."lastRatePaisa", "updatedAt" = EXCLUDED."updatedAt"
    RETURNING "productId"
  `;
  const gone = productIds.filter((id) => !kept.some((k) => k.productId === id));
  if (gone.length > 0) await tx.customerProductPrice.deleteMany({ where: { customerId, productId: { in: gone } } });
}

// Goods going back on the shelf in a color that was taken off the product since.
// Without the color on the product that stock can't be seen, sold or corrected,
// so the color comes back with it.
export async function restoreColors(tx: Tx, items: { productId: string | null; colorId: string | null }[]) {
  const data = items.flatMap((i) => (i.productId && i.colorId ? [{ productId: i.productId, colorId: i.colorId }] : []));
  if (data.length > 0) await tx.productColor.createMany({ data, skipDuplicates: true });
}

// Money taken at billing time. Cheques land in the register as PENDING and only
// hit the bank when they clear; cash and online move an account straight away.
//
// `ctx.date` is the bill's date: money received on a backdated bill belongs in
// the cash book on that day, not on the day the bill was typed in. The cheque's
// own `chequeDate` stays separate — that is the date written on the cheque.
export async function writeInvoicePayments(
  tx: Tx,
  ctx: { invoiceId: string; invoiceNumber: number; customerName: string; note: string; date?: Date },
  payments: PaymentInput[]
) {
  if (payments.length === 0) return;

  const cheques = payments.filter((p) => p.method === "CHEQUE");
  const direct = payments.filter((p) => p.method !== "CHEQUE");

  // Cheques first, in one insert, so their ids can be attached to the payments.
  // createManyAndReturn preserves input order.
  const createdCheques = cheques.length
    ? await tx.cheque.createManyAndReturn({
        data: cheques.map((p) => ({
          number: p.chequeNumber || "(no number)",
          bank: p.chequeBank || "(bank)",
          amountPaisa: p.amountPaisa,
          chequeDate: p.chequeDate ? new Date(p.chequeDate) : ctx.date ?? new Date(),
          direction: "RECEIVED" as const,
          status: "PENDING" as const,
          partyName: ctx.customerName,
        })),
        select: { id: true },
      })
    : [];

  // Each cash / online payment lands in the account picked for it (checked:
  // in use, and the right kind), or the main one. Kept on the payment row so a
  // later edit or void takes the money back out of the same account.
  // One read for every account, whatever the number of payments.
  const needsAccount = payments.some((p) => p.method !== "CHEQUE");
  const all = needsAccount
    ? await tx.moneyAccount.findMany({ orderBy: { createdAt: "asc" }, select: { id: true, kind: true, active: true, name: true } })
    : [];
  const accountIds = payments.map((p) => {
    if (p.method === "CHEQUE") return null;
    const kind = accountKindFor(p.method);
    if (!p.accountId) {
      const main = all.find((a) => a.kind === kind);
      if (!main) throw new MissingMoneyAccountError(kind);
      return main.id;
    }
    const a = all.find((x) => x.id === p.accountId);
    if (!a) throw new MissingMoneyAccountError(kind, "That account no longer exists. Refresh the page and pick another. Nothing was saved.");
    if (!a.active) throw new MissingMoneyAccountError(kind, `${a.name} is hidden on the Cash & Bank page. Pick another account. Nothing was saved.`);
    if (a.kind !== kind) {
      throw new MissingMoneyAccountError(kind, kind === "CASH" ? `Cash has to go into a Cash account, not ${a.name}. Nothing was saved.` : `${a.name} is a Cash account. Online money goes into a Bank or wallet account. Nothing was saved.`);
    }
    return a.id;
  });

  if (direct.length > 0) {
    const movements = payments
      .map((p, i) => ({ p, accountId: accountIds[i] }))
      .filter(({ p }) => p.method !== "CHEQUE")
      .map(({ p, accountId }) => ({ accountId: accountId as string, amountPaisa: p.amountPaisa }))
      .map((m) => ({
        accountId: m.accountId,
        type: "SALE_RECEIPT" as const,
        amountPaisa: m.amountPaisa,
        note: ctx.note,
        ...(ctx.date ? { date: ctx.date } : {}),
      }));
    if (movements.length > 0) await tx.moneyMovement.createMany({ data: movements });
  }

  let chequeIdx = 0;
  await tx.invoicePayment.createMany({
    data: payments.map((p, i) => ({
      invoiceId: ctx.invoiceId,
      method: p.method,
      amountPaisa: p.amountPaisa,
      accountId: accountIds[i],
      chequeId: p.method === "CHEQUE" ? (createdCheques[chequeIdx++]?.id ?? null) : null,
    })),
  });
}

// Undo money a bill already took, for an edit or a void.
//
// `chequeAction` is the difference between the two: editing a bill removes the
// cheque it created outright (it was never real), while voiding marks it
// BOUNCED so the register still shows the cheque existed and failed.
//
// `opts.date` should be the date the money being undone was originally taken —
// the bill's own date. Reversing a backdated bill's cash today would leave that
// day's cash book short and today's long, even though nothing really moved.
export async function reverseInvoiceMoney(
  tx: Tx,
  payments: ExistingPayment[],
  opts: { note: string; chequeAction: "delete" | "bounce"; date?: Date }
) {
  if (payments.length === 0) return;

  const chequeIds = payments
    .filter((p) => p.method === "CHEQUE" && p.chequeId)
    .map((p) => p.chequeId as string);

  if (chequeIds.length > 0) {
    if (opts.chequeAction === "delete") {
      // Drop the link first — the payment rows may outlive this call.
      // (editInvoice refuses bills whose cheque already cleared or bounced — see
      // editBlocker — so every cheque here is still PENDING.)
      await tx.invoicePayment.updateMany({
        where: { id: { in: payments.filter((p) => p.chequeId).map((p) => p.id) } },
        data: { chequeId: null },
      });
      await tx.cheque.deleteMany({ where: { id: { in: chequeIds } } });
    } else {
      // A PENDING cheque is handed back and never presented: mark it BOUNCED so
      // the register shows it failed. A CLEARED cheque is different — the money
      // really reached us, so it stays CLEARED and is refunded below.
      await tx.cheque.updateMany({
        where: { id: { in: chequeIds }, status: "PENDING" },
        data: { status: "BOUNCED", clearedAt: null },
      });
      await refundClearedCheques(tx, chequeIds, opts.note);
    }
  }

  // One reversing row per original payment, so the cash book still reconciles
  // line by line against what was taken.
  const direct = payments.filter((p) => p.method !== "CHEQUE");
  if (direct.length === 0) return;

  const accounts = await getMoneyAccountIds(tx);
  const movements = direct
    .map((p) => ({ accountId: p.accountId ?? accountIdOrThrow(accounts, accountKindFor(p.method)), amountPaisa: p.amountPaisa }))
    .map((m) => ({
      accountId: m.accountId,
      type: "VOID_REVERSAL" as const,
      amountPaisa: -m.amountPaisa,
      note: opts.note,
      ...(opts.date ? { date: opts.date } : {}),
    }));
  if (movements.length > 0) await tx.moneyMovement.createMany({ data: movements });
}

// Money from a cleared cheque on a voided bill has to go back out of the account
// it was cashed or deposited into, today — that is when the refund happens.
//
// The cheque row has no account of its own; setChequeStatus writes the
// destination into the CHEQUE_CLEAR movement's note ("Cheque 123 (RECEIVED) →
// cash"), so that is where it is read back from. Falls back to the bank.
export async function refundClearedCheques(tx: Tx, chequeIds: string[], note: string) {
  const cleared = await tx.cheque.findMany({ where: { id: { in: chequeIds }, status: "CLEARED" } });
  if (cleared.length === 0) return;
  const [accounts, clears] = await Promise.all([
    getMoneyAccountIds(tx),
    tx.moneyMovement.findMany({
      where: {
        type: "CHEQUE_CLEAR",
        OR: cleared.map((c) => ({ amountPaisa: c.amountPaisa, note: { startsWith: `Cheque ${c.number} (RECEIVED)` } })),
      },
      select: { accountId: true, amountPaisa: true, note: true },
    }),
  ]);
  const data = cleared
    .map((c) => {
      const clear = clears.find((m) => m.amountPaisa === c.amountPaisa && m.note?.startsWith(`Cheque ${c.number} (RECEIVED)`));
      // Cheques cleared since 2026-12-18 remember their account; older ones are
      // traced through their CHEQUE_CLEAR note, then the main bank.
      return { accountId: c.accountId ?? clear?.accountId ?? accountIdOrThrow(accounts, "BANK"), amountPaisa: c.amountPaisa, number: c.number };
    })
    .map((m) => ({
      accountId: m.accountId,
      type: "VOID_REVERSAL" as const,
      amountPaisa: -m.amountPaisa,
      note: `${note} — refund of cleared cheque ${m.number}`,
    }));
  if (data.length > 0) await tx.moneyMovement.createMany({ data });
}

// Hold a bill and its cheques until the transaction ends, so an edit, a void and
// a cheque being cleared take turns. Read the bill AFTER this: what was read
// before may already have been changed by whoever held it.
export async function lockBill(tx: Tx, invoiceId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" = ${invoiceId} FOR NO KEY UPDATE`;
  await tx.$queryRaw`
    SELECT c."id" FROM "Cheque" c JOIN "InvoicePayment" p ON p."chequeId" = c."id"
    WHERE p."invoiceId" = ${invoiceId} ORDER BY c."id" FOR NO KEY UPDATE OF c
  `;
}

// Why a bill cannot be voided, or null when it can (see returnsBlockingVoid).
export async function voidBlocker(tx: Tx, invoiceId: string): Promise<string | null> {
  const bill = await tx.invoice.findUnique({ where: { id: invoiceId }, select: { id: true, customerId: true, createdAt: true } });
  return bill ? returnsBlockingVoid(tx, bill) : null;
}

// Why a bill cannot be edited, or null when it can.
//
// Editing removes and re-creates the bill's payments. A cheque that already
// cleared is money in the bank, and one that bounced is history the register
// must keep — re-creating either would leave a fresh PENDING cheque for money
// that has already been settled one way or the other.
export async function editBlocker(tx: Tx, invoiceId: string): Promise<string | null> {
  const settled = await tx.invoicePayment.findMany({
    where: { invoiceId, cheque: { status: { in: ["CLEARED", "BOUNCED"] } } },
    select: { cheque: { select: { number: true, status: true } } },
  });
  if (settled.length === 0) return null;
  const c = settled[0].cheque!;
  return `Cheque ${c.number} on this bill has already ${c.status === "CLEARED" ? "cleared" : "bounced"}, so its payments can no longer be changed. Void the bill and make a new one, or record a return.`;
}

// A re-issued bill takes over the payments received against the one it replaces,
// oldest first, up to what it still owes. What doesn't fit stays on the customer's
// account as an advance. Reversed payments and bounced cheques don't count, so
// they stay listed on the voided bill.
export async function moveBillPayments(tx: Tx, fromId: string, toId: string, owingPaisa: number) {
  const links = await tx.paymentAllocation.findMany({
    where: {
      invoiceId: fromId,
      payment: { reversedAt: null, OR: [{ chequeId: null }, { cheque: { status: { not: "BOUNCED" } } }] },
    },
    orderBy: [{ payment: { date: "asc" } }, { id: "asc" }],
    select: { id: true, amountPaisa: true },
  });
  let room = owingPaisa;
  const whole: string[] = [];
  const left: string[] = [];
  const part: { id: string; amountPaisa: number }[] = []; // one at most
  for (const l of links) {
    if (l.amountPaisa <= room) whole.push(l.id);
    else if (room > 0) part.push({ id: l.id, amountPaisa: room });
    else left.push(l.id);
    room = Math.max(0, room - l.amountPaisa);
  }
  if (whole.length > 0) await tx.paymentAllocation.updateMany({ where: { id: { in: whole } }, data: { invoiceId: toId } });
  for (const p of part) await tx.paymentAllocation.update({ where: { id: p.id }, data: { invoiceId: toId, amountPaisa: p.amountPaisa } });
  if (left.length > 0) await tx.paymentAllocation.deleteMany({ where: { id: { in: left } } });
}

type GoodsLine = { productId: string | null; description: string | null; qtyMilli: number };
const goodsKey = (l: Omit<GoodsLine, "qtyMilli">) => l.productId ?? `custom:${itemKey(l.description ?? "")}`;
function goodsTotals(lines: GoodsLine[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const l of lines) m.set(goodsKey(l), (m.get(goodsKey(l)) ?? 0) + l.qtyMilli);
  return m;
}

// Why this change to a bill clashes with goods that already came back on it, or
// null when it doesn't.
//
// A return put those goods back and credited (or refunded) this customer. The
// bill must go on showing that they were sold to them: lowering it below what came
// back, moving it to someone else or making it record-only would restock or credit
// the same goods twice. Rates, added goods and a smaller cut are all fine. Call it
// with the bill and the customer locked (see returnsBlockingVoid for the void).
export async function returnsBlockingEdit(
  tx: Tx,
  was: { id: string; customerId: string; status: string; createdAt: Date; items: (GoodsLine & { unit: string })[] },
  next: { customerId: string; recordOnly: boolean; lines: GoodsLine[] }
): Promise<string | null> {
  const numbered = (ns: number[]) => [...new Set(ns)].sort((a, b) => a - b).map((n) => `#${n}`).join(", ");
  const before = goodsTotals(was.items);
  const after = goodsTotals(next.lines);

  const linked = await tx.creditNote.findMany({
    where: { invoiceId: was.id },
    select: { number: true, items: { select: { productId: true, description: true, qtyMilli: true, product: { select: { name: true } } } } },
  });
  if (linked.length > 0) {
    const notes = numbered(linked.map((r) => r.number));
    if (next.customerId !== was.customerId) {
      return `This bill has return ${notes} against it, so it can't be moved to another customer. Record a return for the rest of the goods, then make a new bill for the right customer.`;
    }
    if (next.recordOnly) return `This bill has return ${notes} against it, so it can't be made record only: it has to count in the accounts.`;
    const returned = linked.flatMap((r) => r.items);
    for (const [key, back] of goodsTotals(returned)) {
      const had = before.get(key);
      // Not on the bill as it stood (a custom item typed under another name).
      if (had === undefined || (after.get(key) ?? 0) >= Math.min(back, had)) continue;
      const item = returned.find((r) => goodsKey(r) === key)!;
      const unit = was.items.find((i) => goodsKey(i) === key)?.unit;
      return `${formatQtyUnit(back, unit)} of ${item.product?.name ?? item.description} already came back on return ${notes}, so this bill can't have less than that.`;
    }
  }

  // Returns saved without naming a bill, when the customer's other bills don't
  // cover them. A record-only bill never covered any.
  if (was.status !== "ACTIVE") return null;
  const stays = next.customerId === was.customerId && !next.recordOnly;
  const cut = new Map<string, number>();
  for (const it of was.items) {
    if (!it.productId) continue;
    const less = before.get(it.productId)! - (stays ? (after.get(it.productId) ?? 0) : 0);
    if (less > 0) cut.set(it.productId, less);
  }
  if (cut.size === 0) return null;
  const productIds = [...cut.keys()];
  const loose = await tx.creditNoteItem.findMany({
    where: { productId: { in: productIds }, creditNote: { customerId: was.customerId, invoiceId: null, createdAt: { gt: was.createdAt } } },
    select: { productId: true, creditNote: { select: { number: true } } },
  });
  if (loose.length === 0) return null;
  const sold = await tx.invoiceItem.groupBy({
    by: ["productId"],
    where: { productId: { in: productIds }, invoice: { customerId: was.customerId, status: "ACTIVE" } },
    _sum: { qtyMilli: true },
  });
  const back = await tx.creditNoteItem.groupBy({
    by: ["productId"],
    where: { productId: { in: productIds }, creditNote: { customerId: was.customerId } },
    _sum: { qtyMilli: true },
  });
  const qtyOf = (rows: { productId: string | null; _sum: { qtyMilli: number | null } }[], id: string) =>
    rows.find((r) => r.productId === id)?._sum.qtyMilli ?? 0;
  const clash = loose.filter((l) => {
    const left = qtyOf(sold, l.productId!) - qtyOf(back, l.productId!);
    return Math.max(0, cut.get(l.productId!)! - left) > Math.max(0, -left);
  });
  if (clash.length === 0) return null;
  return `Goods on this bill already came back on return ${numbered(clash.map((l) => l.creditNote.number))}. Taking them off the bill as well would count them back twice.`;
}

// Void a bill: stock back, money taken at billing reversed, status VOIDED, and the
// quotation it came from (if any) re-opened so it can be billed again.
//
// The reversal of cash/online money is dated to the BILL's day — a voided bill
// is a wrong entry, so that day's cash book should net to zero rather than leave
// it high and today's short.
export async function voidInvoiceTx(
  tx: Tx,
  invoiceId: string,
  by: { userId: string | null; reason: string }
): Promise<{ ok: true; number: number; customerName: string; websiteRef: string | null } | { ok: false; error: string }> {
  // Held first, so two people voiding the same bill can't both put its stock back.
  await lockBill(tx, invoiceId);
  const invoice = await tx.invoice.findUnique({
    where: { id: invoiceId },
    include: { items: true, payments: true, customer: true, quotation: { select: { id: true } } },
  });
  if (!invoice) return { ok: false, error: "Bill not found" };
  if (invoice.status === "VOIDED") return { ok: false, error: "Already voided" };
  await lockCustomer(tx, invoice.customerId);
  const blocked = await voidBlocker(tx, invoiceId);
  if (blocked) return { ok: false, error: blocked };
  const closed = await closedPeriodError(invoice.date, `Bill #${invoice.number}`, tx);
  if (closed) return { ok: false, error: closed };

  // Put the stock back with reversing movements (history stays traceable).
  // An old bill never took any, so there is nothing to put back.
  if (!invoice.isOld) await writeVoidRestock(tx, invoice.id, invoice.number, invoice.items);
  // When is the money reversed (accounting P2)? A bill voided on the day it was
  // entered was a slip caught at once: reverse it on the bill's own date so that
  // day nets to zero. A bill voided on a later day is a correction made today:
  // reverse it today, so days already counted keep their figures.
  await reverseInvoiceMoney(tx, invoice.payments, {
    note: `Bill #${invoice.number} voided`,
    chequeAction: "bounce",
    date: isToday(invoice.createdAt) ? invoice.date : undefined,
  });
  // Money the bill paid out for outside items comes back, on the same day rule.
  await reverseOutsideCosts(tx, invoiceId, {
    note: `Bill #${invoice.number} voided: outside item money put back`,
    date: isToday(invoice.createdAt) ? invoice.date : undefined,
  });
  await tx.invoice.update({
    where: { id: invoiceId },
    data: { status: "VOIDED", voidedAt: new Date(), voidedById: by.userId, voidReason: by.reason },
  });
  // The customer's last rate goes back to the one on their latest other bill.
  if (!invoice.isOld) await refreshLastPrices(tx, invoice.customerId, invoice.items.map((i) => i.productId));
  if (invoice.quotation) {
    await tx.quotation.update({
      where: { id: invoice.quotation.id },
      data: { status: "OPEN", invoiceId: null, closedAt: null },
    });
  }
  return { ok: true, number: invoice.number, customerName: invoice.customer.name, websiteRef: invoice.websiteRef };
}

// Stock coming back in when a bill is voided — reversing rows rather than
// deletions, so the history stays traceable. Each line goes back to the location
// it was sold from.
export async function writeVoidRestock(
  tx: Tx,
  invoiceId: string,
  invoiceNumber: number,
  items: { productId: string | null; colorId: string | null; locationId: string; qtyMilli: number; unitCostPaisa: number }[]
) {
  // Custom lines were never in stock, so nothing comes back for them.
  const stocked = items.filter((it): it is typeof it & { productId: string } => it.productId !== null);
  if (stocked.length === 0) return;
  await restoreColors(tx, stocked);
  await tx.stockMovement.createMany({
    data: stocked.map((it) => ({
      productId: it.productId,
      type: "ADJUST" as const,
      qtyMilli: it.qtyMilli, // positive = back into stock
      colorId: it.colorId,
      locationId: it.locationId,
      unitCostPaisa: it.unitCostPaisa,
      reason: `Bill #${invoiceNumber} voided`,
      invoiceId,
    })),
  });
}
