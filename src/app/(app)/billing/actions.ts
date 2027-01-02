"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { safeAction, SaveRefused } from "@/lib/action-errors";
import { TX_OPTIONS } from "@/lib/tx";
import { requireUserApi, requirePermApi } from "@/lib/guards";
import { oldBillMoneyWarning } from "@/lib/old-bill-money";
import { rupeesToPaisa, formatPKR } from "@/lib/money";
import { dateFromInput, dateInputValue } from "@/lib/dates";
import { getLocationStockMap, getStockAtLocation } from "@/lib/stock";
import { lockProducts } from "@/lib/stock-lock";
import type { Prisma } from "@/generated/prisma/client";
import { stockKey } from "@/lib/variants";
import { SHOP_LOCATION_ID, locStockKey } from "@/lib/locations";
import { belowCostNames, billTotal, billItemRows, buildLines, costsAtSale, discountFor, discountRsSchema, itemSchema, type BuiltLine } from "@/lib/bill-lines";
import { PAYMENTS_WITH_CHEQUE, docTotal, getCustomerBalance, sumPaid } from "@/lib/receivables";
import { lockAndCheckCheque } from "@/lib/customer-payments";
import { lockCustomer } from "@/lib/returns";
import { sameText } from "@/lib/same-text";
import { audit } from "@/lib/audit";
import { can } from "@/lib/permissions";
import { closedPeriodError } from "@/lib/period";
import { changeOutsideCosts, outsideCostTotal, writeOutsideCosts } from "@/lib/outside-cost";
import { cashSaleError, editLockError, sameMoney, shortStockError } from "@/lib/bill-rules";
import { checkWebsiteRef, lockWebsiteRef, otherBillsWarning } from "@/lib/website/bill-ref";
import {
  voidBlocker,
  editBlocker,
  lockBill,
  moveBillPayments,
  refreshLastPrices,
  restoreColors,
  returnColorless,
  returnsBlockingEdit,
  reverseInvoiceMoney,
  showProductsAgain,
  voidInvoiceTx,
  writeInvoicePayments,
  writeSaleStock,
  type PaymentInput,
} from "@/lib/billing-effects";


// Form input carries rupees; everything below the line works in paisa.
function toPaymentInputs(
  payments: { method: "CASH" | "CHEQUE" | "ONLINE"; amountRs: number; accountId?: string; chequeNumber?: string; chequeBank?: string; chequeDate?: string }[]
): PaymentInput[] {
  return payments.map((p) => ({
    method: p.method,
    amountPaisa: rupeesToPaisa(p.amountRs),
    // A cheque has no account until it clears (the Cheques page asks then).
    accountId: p.method === "CHEQUE" ? null : p.accountId || null,
    chequeNumber: p.chequeNumber,
    chequeBank: p.chequeBank,
    chequeDate: p.chequeDate,
  }));
}

// A cheque already entered on another bill, as a payment or on the Cheques page can't
// pay this bill too. `ownBillId`: the bill being edited or replaced, whose cheques
// this save writes again. One saved without a number comes back as "(no number)".
async function checkBillCheques(tx: Prisma.TransactionClient, payments: PaymentInput[], ownBillId?: string) {
  const cheques = payments
    .filter((p) => p.method === "CHEQUE" && p.chequeNumber !== "(no number)")
    .map((p) => ({ number: p.chequeNumber, bank: p.chequeBank, amountPaisa: p.amountPaisa, direction: "RECEIVED" as const }));
  await lockAndCheckCheque(tx, cheques, ownBillId ? [ownBillId] : []);
}

export type InvoiceResult =
  | { ok: true; invoiceId: string; number: number }
  | {
      ok: false;
      error?: string;
      belowCost?: string[];
      shortStock?: ShortStock[];
      creditWarning?: string;
      websiteWarning?: string;
      // Money on an old bill that the opening balance may already hold.
      oldMoney?: string;
      // The quotation was made for someone else (`error` says the same, for callers
      // that don't ask).
      quoteWarning?: string;
      // This paper bill's number is already on another old bill.
      sameOldBill?: string;
    };

// Quantities on the stock check are thousandths of the product's unit.
export type ShortStock = {
  productId: string;
  colorId: string | null;
  name: string;
  unit: string;
  available: number; // in the bill's location
  requested: number;
  location: string; // the bill's location, e.g. "Shop"
  elsewhere: { location: string; available: number }[]; // other locations that have some
};

const paymentSchema = z.object({
  method: z.enum(["CASH", "CHEQUE", "ONLINE"]),
  amountRs: z.coerce.number().positive(),
  // Which Cash / Bank / wallet account it went into (client request 2026-12-18).
  // Blank = the main account of that kind.
  accountId: z.string().optional(),
  chequeNumber: z.string().optional(),
  chequeBank: z.string().optional(),
  chequeDate: z.string().optional(),
});

const invoiceSchema = z.object({
  customerId: z.string().min(1),
  // The day the sale happened, `YYYY-MM-DD` from the form. Blank = right now.
  // Goods often leave before the bill gets typed in, so this has to be settable.
  date: z.string().optional(),
  notes: z.string().optional(),
  // Set when this bill is made from an accepted quotation (createInvoice only).
  quotationId: z.string().optional(),
  // Where the stock comes out of (client C). Blank = Shop.
  locationId: z.string().optional(),
  // Re-issue (createInvoice only): this new bill replaces that one, which is
  // voided in the same transaction. Needs the Re-issue bills switch.
  replacesInvoiceId: z.string().optional(),
  // Why the owner is selling more than is in stock (required with confirmShortStock).
  shortStockReason: z.string().trim().max(200).optional(),
  // acknowledgements
  confirmBelowCost: z.boolean().default(false),
  confirmShortStock: z.boolean().default(false),
  confirmOverLimit: z.boolean().default(false),
  confirmWebsite: z.boolean().default(false),
  confirmOldMoney: z.boolean().default(false),
  confirmQuoteCustomer: z.boolean().default(false),
  confirmSameOldBill: z.boolean().default(false),
  // The website order this bill is for. Left out = the form didn't offer it.
  websiteRef: z.string().max(40, "That is not a website order number.").optional(),
  // Split payments (improvement 6). Anything not covered here becomes udhaar.
  payments: z.array(paymentSchema).default([]),
  items: z.array(itemSchema).min(1, "Add at least one line"),
  // Whole-bill discount in rupees (client request 2026-12-18), checked here
  // against the saved lines.
  discountRs: discountRsSchema,
  // Old paper bill (client request 2026-12-05): moves no stock. recordOnly =
  // also counts in no balance or report (status RECORD); it takes no payment.
  isOld: z.boolean().default(false),
  oldBillNo: z.string().trim().max(40, "Old bill number is too long").optional(),
  recordOnly: z.boolean().default(false),
});

type InvoiceInput = z.infer<typeof invoiceSchema>;

// The old-bill rules shared by create and edit. Returns an error sentence, or
// null when the bill may be saved.
function oldBillProblem(d: InvoiceInput, mayEnterOld: boolean): string | null {
  if (d.recordOnly && !d.isOld) return "Only an old bill can be record-only.";
  if (d.isOld && !mayEnterOld) return "You don't have permission to enter old bills. Ask the owner.";
  if (d.recordOnly && d.payments.length > 0) {
    return "A record-only bill takes no payment. Remove the payment, or let the bill count in accounts.";
  }
  if (d.recordOnly && d.items.some((i) => !i.productId && i.costPaidFromId)) {
    return 'A record-only bill moves no money. Untick "I paid for this item now", or let the bill count in accounts.';
  }
  return null;
}

// Asked once when the same paper bill may be getting typed in a second time. The
// import skips such a bill. A bill being corrected that keeps its number isn't asked.
async function sameOldBillWarning(d: InvoiceInput, correcting: { id: string; isOld: boolean; oldBillNo: string | null } | null): Promise<string | null> {
  const no = d.isOld && !d.confirmSameOldBill ? d.oldBillNo : undefined;
  if (!no || (correcting?.isOld && correcting.oldBillNo?.trim().toLowerCase() === no.toLowerCase())) return null;
  const twin = await prisma.invoice.findFirst({
    where: { isOld: true, oldBillNo: sameText(no), status: { not: "VOIDED" }, ...(correcting ? { id: { not: correcting.id } } : {}) },
    select: { number: true, customer: { select: { name: true } } },
    orderBy: { number: "asc" },
  });
  return twin ? `Old bill ${no} is already entered as bill #${twin.number} for ${twin.customer.name}. Save it only if this is a different paper bill with the same number.` : null;
}

// The accounts a bill being corrected already uses: its money may stay in them even
// after they were hidden.
const accountsOn = (bill: { payments: { accountId: string | null }[]; items: { costPaidFromId: string | null }[] }) => [
  ...bill.payments.map((p) => p.accountId),
  ...bill.items.map((i) => i.costPaidFromId),
];

// An old bill's cash or online money stays as it was: same amounts, same accounts,
// same day. Then nothing is added to any account, so there is nothing to ask about.
function sameOldMoney(was: { date: Date; payments: Parameters<typeof sameMoney>[0] }, payments: PaymentInput[], date: Date): boolean {
  const direct = <T extends { method: string }>(ps: T[]) => ps.filter((p) => p.method !== "CHEQUE");
  return dateInputValue(was.date) === dateInputValue(date) && sameMoney(direct(was.payments), direct(payments));
}

// Last rate sold to this customer for this product (spec feature 14).
export async function getLastPrice(
  customerId: string,
  productId: string
): Promise<{ rateRs: number } | null> {
  const user = await requireUserApi();
  if (!can(user.access, "billing") && !can(user.access, "quotations")) return null;
  const row = await prisma.customerProductPrice.findUnique({
    where: { customerId_productId: { customerId, productId } },
  });
  if (!row) return null;
  return { rateRs: row.lastRatePaisa / 100 };
}

// The bill's location: the one asked for, or Shop. Null when it doesn't exist.
async function resolveLocation(locationId: string | undefined) {
  return prisma.location.findUnique({ where: { id: locationId || SHOP_LOCATION_ID }, select: { id: true, name: true } });
}

// Stock lines asking for more than is on the shelf IN THE BILL'S LOCATION, per
// color variant. `returning` = what the old version of an edited bill (sold from
// this same location) is about to put back (stockKey). A bill that takes no more of
// something than it already had is never short of it, even when the shelf is below
// zero. Each short line also lists the other locations that have some, so the
// counter knows to transfer it first.
async function findShortStock(
  lines: BuiltLine[],
  location: { id: string; name: string },
  returning = new Map<string, number>(),
  db: Prisma.TransactionClient = prisma
): Promise<ShortStock[]> {
  const needed = new Map<string, { productId: string; colorId: string | null; name: string; unit: string; total: number }>();
  const productIds = new Set<string>();
  for (const l of lines) {
    if (!l.productId) continue;
    productIds.add(l.productId);
    const k = stockKey(l.productId, l.colorId);
    const prev = needed.get(k);
    needed.set(k, { productId: l.productId, colorId: l.colorId, name: l.name, unit: l.unit, total: (prev?.total ?? 0) + l.qtyMilli });
  }
  const here = await getStockAtLocation(location.id, [...productIds], db);
  const short: ShortStock[] = [];
  for (const [key, l] of needed) {
    const had = returning.get(key) ?? 0;
    const available = (here.byColor.get(key) ?? 0) + had;
    if (l.total > available && l.total > had)
      short.push({ productId: l.productId, colorId: l.colorId, name: l.name, unit: l.unit, available, requested: l.total, location: location.name, elsewhere: [] });
  }
  if (short.length) {
    // Only worked out when something is short — the normal save path stays one query.
    // One after the other: a transaction has a single connection.
    const everywhere = await getLocationStockMap(short.map((s) => s.productId), db);
    const locations = await db.location.findMany({ where: { id: { not: location.id } }, select: { id: true, name: true } });
    for (const s of short) {
      s.elsewhere = locations
        .map((loc) => ({ location: loc.name, available: everywhere.get(locStockKey(s.productId, s.colorId, loc.id)) ?? 0 }))
        .filter((x) => x.available > 0);
    }
  }
  return short;
}

// What an edited bill is about to put back into `locationId` — only what it sold
// from there, and nothing for an old paper bill, which never took any stock.
function returningStock(
  items: { productId: string | null; colorId: string | null; locationId: string; qtyMilli: number }[],
  isOld: boolean,
  locationId: string
): Map<string, number> {
  const returning = new Map<string, number>();
  for (const it of items) {
    if (isOld || !it.productId || it.locationId !== locationId) continue;
    const k = stockKey(it.productId, it.colorId);
    returning.set(k, (returning.get(k) ?? 0) + it.qtyMilli);
  }
  return returning;
}

// What a bill being replaced or edited adds to this customer's balance now, so the
// credit-limit check can take it out. Nothing when it is someone else's bill, or a
// record-only or voided one: their balance doesn't hold it.
function owedOnOldBill(
  bill: (Parameters<typeof docTotal>[0] & { customerId: string; status: string; payments: Parameters<typeof sumPaid>[0] }) | null,
  customerId: string
): number {
  return bill && bill.customerId === customerId && bill.status === "ACTIVE" ? docTotal(bill) - sumPaid(bill.payments) : 0;
}

export async function createInvoice(input: unknown): Promise<InvoiceResult> {
  return safeAction(async () => {
    const user = await requirePermApi("billing");
    const parsed = invoiceSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    }
    const d = parsed.data;
    // Which switch this bill needs: a re-issue, an old paper bill, or a new bill.
    if (d.replacesInvoiceId) {
      if (!can(user.access, "billReissue")) return { ok: false, error: "You don't have permission to re-issue bills. Ask the owner." };
    } else if (!d.isOld && !can(user.access, "billMake")) {
      return { ok: false, error: "You don't have permission to make new bills. Ask the owner." };
    }
    const oldProblem = oldBillProblem(d, can(user.access, "oldBills"));
    if (oldProblem) return { ok: false, error: oldProblem };
    if (d.isOld && d.quotationId) return { ok: false, error: "A bill made from a quotation can't be an old bill." };

    // The bill being replaced (re-issue). Its goods come back as this one is saved,
    // at the cost they left at.
    const replaced = d.replacesInvoiceId
      ? await prisma.invoice.findUnique({ where: { id: d.replacesInvoiceId }, include: { items: true, payments: PAYMENTS_WITH_CHEQUE } })
      : null;
    const built = await buildLines(d.items, replaced ? costsAtSale(replaced.items) : undefined);
    if ("error" in built) return { ok: false, error: built.error };
    const { lines } = built;
    const location = await resolveLocation(d.locationId);
    if (!location) return { ok: false, error: "That stock location no longer exists. Refresh the page." };

    // --- Improvement 1: don't let stock go negative silently ------------------
    // An old bill takes nothing from stock, so there is nothing to run short of.
    if (!d.isOld && !d.confirmShortStock) {
      const returning = replaced ? returningStock(replaced.items, replaced.isOld, location.id) : undefined;
      const shortStock = await findShortStock(lines, location, returning);
      if (shortStock.length > 0) return { ok: false, shortStock };
    }
    const shortErr = shortStockError(d, user.role);
    if (shortErr) return { ok: false, error: shortErr };

    // The bill's date also dates the cash it takes, so a backdated bill lands
    // whole on that day instead of being split across two. Never into closed books.
    const billDate = dateFromInput(d.date);
    const closed = await closedPeriodError(billDate ?? new Date(), "A bill");
    if (closed) return { ok: false, error: closed };

    // Re-issue: the bill being replaced must be voidable — checked up front so the
    // user gets a clear message instead of a failed transaction.
    if (d.replacesInvoiceId) {
      // A record-only old bill (RECORD) can be re-issued too; only a voided one cannot.
      if (!replaced || replaced.status === "VOIDED") return { ok: false, error: "The bill being re-issued is not active any more." };
      if (replaced.isOld && !can(user.access, "oldBills")) {
        return { ok: false, error: "You don't have permission to change old bills. Ask the owner." };
      }
      const blocked = (await voidBlocker(prisma, replaced.id)) ?? (await closedPeriodError(replaced.date, `Bill #${replaced.number}`));
      if (blocked) return { ok: false, error: blocked };
    }
    // A re-issue keeps the website order of the bill it replaces.
    const website = await checkWebsiteRef(d.websiteRef, user.access, replaced, d.confirmWebsite);
    if (!("ref" in website)) return { ok: false, ...website };

    // --- Below-cost warning (feature 15), checked server-side so staff never see cost
    if (!d.confirmBelowCost) {
      const below = belowCostNames(lines);
      if (below.length > 0) return { ok: false, belowCost: below };
    }

    const customer = await prisma.customer.findUnique({ where: { id: d.customerId } });
    if (!customer) return { ok: false, error: "Customer not found." };

    const quotation = d.quotationId
      ? await prisma.quotation.findUnique({ where: { id: d.quotationId }, select: { id: true, number: true, status: true, customerId: true, customer: { select: { name: true } } } })
      : null;
    if (d.quotationId && !quotation) return { ok: false, error: "Quotation not found." };
    if (quotation && quotation.status !== "OPEN") {
      return { ok: false, error: `Quotation Q-${quotation.number} is already ${quotation.status.toLowerCase()}.` };
    }
    // Usually a slip, but a walk-in's quotation is often billed to them by name.
    if (quotation && quotation.customerId !== customer.id && !d.confirmQuoteCustomer) {
      const quoteWarning = `Quotation Q-${quotation.number} was made for ${quotation.customer.name}, but this bill is for ${customer.name}.`;
      return { ok: false, quoteWarning, error: `${quoteWarning} Nothing was saved.` };
    }

    const linesTotal = billTotal(lines);
    const disc = discountFor(linesTotal, d.discountRs);
    if ("error" in disc) return { ok: false, error: disc.error };
    const discountBps = 0;
    const discountPaisa = disc.paisa;
    const total = linesTotal - discountPaisa;
    const receivedPaisa = d.payments.reduce((s, p) => s + rupeesToPaisa(p.amountRs), 0);
    if (receivedPaisa > total) {
      return { ok: false, error: "Payments are more than the bill total." };
    }
    const udhaarPaisa = total - receivedPaisa;
    // A record-only old bill charges nobody, so the Cash Sale rule does not apply.
    const cashErr = d.recordOnly ? null : cashSaleError(customer.isCashCustomer, udhaarPaisa);
    if (cashErr) return { ok: false, error: cashErr };

    const sameOldBill = await sameOldBillWarning(d, replaced);
    if (sameOldBill) return { ok: false, sameOldBill };

    if (d.isOld && !d.confirmOldMoney && !(replaced && sameOldMoney(replaced, toPaymentInputs(d.payments), billDate ?? new Date()))) {
      const oldMoney = await oldBillMoneyWarning(billDate ?? new Date(), d.payments.map((p) => ({ ...p, amountPaisa: rupeesToPaisa(p.amountRs) })));
      if (oldMoney) return { ok: false, oldMoney };
    }

    // --- Improvement 7: credit limit warning ---------------------------------
    // Not for old bills: that credit was given long ago, the warning can't change it.
    if (!d.isOld && !d.confirmOverLimit && udhaarPaisa > 0 && customer.creditLimitPaisa > 0 && !customer.isCashCustomer) {
      const current = await getCustomerBalance(customer.id);
      const projected = current - owedOnOldBill(replaced, customer.id) + udhaarPaisa;
      if (projected > customer.creditLimitPaisa) {
        return {
          ok: false,
          creditWarning: `${customer.name} would owe ${formatPKR(projected)}, over their ${formatPKR(
            customer.creditLimitPaisa
          )} credit limit.`,
        };
      }
    }

    const primaryMethod =
      udhaarPaisa > 0 && receivedPaisa === 0
        ? "UDHAAR"
        : d.payments[0]?.method ?? (udhaarPaisa > 0 ? "UDHAAR" : "CASH");

    const keepAccounts = replaced ? accountsOn(replaced) : [];
    const result = await prisma.$transaction(async (tx) => {
      // The bill being replaced first, read again in case it was just changed (or
      // moved to another customer: the one it has now is the one to hold).
      if (replaced) {
        await lockBill(tx, replaced.id);
        const now = await tx.invoice.findUnique({ where: { id: replaced.id }, select: { customerId: true } });
        if (now) await lockCustomer(tx, now.customerId);
      }
      const was = replaced
        ? await tx.invoice.findUnique({ where: { id: replaced.id }, include: { items: true, quotation: { select: { id: true } } } })
        : null;
      if (replaced && (!was || was.status === "VOIDED")) {
        throw new SaveRefused(`Bill #${replaced.number} was just voided or re-issued by someone else. Nothing was saved. Refresh the page.`);
      }

      // The check above gives the quick answer. This one decides: with the products
      // held, nobody else can take the same stock between the check and the save.
      if (!d.isOld) await lockProducts(tx, [...lines, ...(was?.items ?? [])].map((l) => l.productId));
      if (!d.isOld && !d.confirmShortStock) {
        const returning = was ? returningStock(was.items, was.isOld, location.id) : undefined;
        const shortStock = await findShortStock(lines, location, returning, tx);
        if (shortStock.length > 0) return { shortStock };
      }
      // Two people billing the same website order: the second sees the first's bill.
      if (website.ref && website.ref !== replaced?.websiteRef && !d.confirmWebsite) {
        await lockWebsiteRef(tx, website.ref);
        const websiteWarning = await otherBillsWarning(tx, website.ref, replaced?.id);
        if (websiteWarning) return { websiteWarning };
      }

      await checkBillCheques(tx, toPaymentInputs(d.payments), replaced?.id);

      const invoice = await tx.invoice.create({
        data: {
          customerId: d.customerId,
          method: primaryMethod,
          notes: d.notes || null,
          createdById: user.id,
          websiteRef: website.ref,
          ...(billDate ? { date: billDate } : {}),
          isOld: d.isOld,
          oldBillNo: d.isOld ? d.oldBillNo || null : null,
          status: d.recordOnly ? "RECORD" : "ACTIVE",
          discountBps,
          discountPaisa,
          items: { create: billItemRows(lines, location.id) },
        },
      });

      // An old bill's goods left before this system counted stock: no movement.
      // Its rates are old too, so they don't replace the customer's last rate.
      if (!d.isOld) {
        await writeSaleStock(tx, invoice.id, lines, location.id);
        if (!customer.isCashCustomer) await refreshLastPrices(tx, d.customerId, lines.map((l) => l.productId));
      }

      // Record each payment taken at billing time (split supported).
      await writeInvoicePayments(
        tx,
        {
          invoiceId: invoice.id,
          invoiceNumber: invoice.number,
          customerName: customer.name,
          note: `Invoice #${invoice.number}`,
          date: billDate,
          keepAccounts,
        },
        toPaymentInputs(d.payments)
      );
      await writeOutsideCosts(tx, { id: invoice.id, number: invoice.number, date: billDate }, lines, keepAccounts);

      // Close the quotation in the same transaction, so a bill can never exist
      // without its quotation being marked accepted (or the other way round).
      if (quotation) {
        const closed = await tx.quotation.updateMany({
          where: { id: quotation.id, status: "OPEN" },
          data: { status: "ACCEPTED", invoiceId: invoice.id, closedAt: new Date() },
        });
        if (closed.count !== 1) throw new SaveRefused(`Quotation Q-${quotation.number} was just accepted or rejected by someone else. Nothing was saved. Refresh the page.`);
      }

      // Re-issue: void the old bill in the same transaction, so the two can never
      // both count. Its quotation (if any) moves to the new bill, and so do the
      // payments received against it.
      if (was) {
        // A new bill for the same day takes the same money again on that day, so the
        // old bill's goes back out on it too: that day, and today, stay as counted.
        const sameDay = dateInputValue(billDate ?? new Date()) === dateInputValue(was.date);
        const v = await voidInvoiceTx(tx, was.id, {
          userId: user.id,
          reason: `Re-issued as bill #${invoice.number}`,
          ...(sameDay ? { moneyDate: was.date } : {}),
        });
        if (!v.ok) throw new SaveRefused(v.error);
        if (was.quotation) {
          await tx.quotation.update({
            where: { id: was.quotation.id },
            data: { status: "ACCEPTED", invoiceId: invoice.id, closedAt: new Date() },
          });
        }
        // A record-only bill holds no payments (they are the customer's advance).
        if (was.customerId === d.customerId && was.status === "ACTIVE" && !d.recordOnly) {
          await moveBillPayments(tx, { fromId: was.id, toId: invoice.id, customerId: d.customerId, owingPaisa: udhaarPaisa });
        }
      }

      return { id: invoice.id, number: invoice.number };
    }, TX_OPTIONS);
    if ("shortStock" in result) return { ok: false, shortStock: result.shortStock };
    if ("websiteWarning" in result) return { ok: false, websiteWarning: result.websiteWarning };

    await audit(
      { id: user.id, username: user.username },
      "INVOICE_CREATE",
      "Invoice",
      result.id,
      `${d.isOld ? "Old bill" : "Bill"} #${result.number} for ${customer.name} — ${formatPKR(total)}${
        discountPaisa ? ` after ${formatPKR(discountPaisa)} discount` : ""
      }${
        d.recordOnly ? " (record only)" : udhaarPaisa > 0 ? ` (${formatPKR(udhaarPaisa)} on udhaar)` : ""
      }${d.isOld && d.oldBillNo ? ` — paper bill ${d.oldBillNo}` : ""}${outsideCostTotal(lines) ? ` — ${formatPKR(outsideCostTotal(lines))} paid out for outside items` : ""}${quotation ? ` — from quotation Q-${quotation.number}` : ""}${
        location.id !== SHOP_LOCATION_ID ? ` — sold from ${location.name}` : ""
      }${replaced ? ` — re-issue of bill #${replaced.number}` : ""}${
        d.confirmShortStock ? ` — sold past stock: ${d.shortStockReason}` : ""
      }`
    );
    if (replaced?.websiteRef) {
      await audit({ id: user.id, username: user.username }, "ONLINE_BILL_VOID", "WebsiteOrder", replaced.websiteRef, `Bill #${replaced.number} voided — re-issued as bill #${result.number}`);
      revalidatePath("/online-orders", "layout");
    }
    if (website.ref) {
      await audit({ id: user.id, username: user.username }, "ONLINE_LINK", "WebsiteOrder", website.ref, `Bill #${result.number} made for website order ${website.ref}`);
      revalidatePath("/online-orders", "layout");
    }

    revalidatePath("/billing");
    if (quotation || replaced) revalidatePath("/quotations");
    revalidatePath("/products");
    revalidatePath("/customers");
    revalidatePath("/");
    return { ok: true, invoiceId: result.id, number: result.number };
}, (error) => ({ ok: false as const, error }));
}

// --- Edit a bill (client request) -----------------------------------------
// Rewrites an ACTIVE bill in place, keeping its number: reverses the old stock
// and money, then applies the new lines and payments.
const editInvoiceSchema = invoiceSchema.extend({ invoiceId: z.string().min(1) });

export async function editInvoice(input: unknown): Promise<InvoiceResult> {
  return safeAction(async () => {
    const user = await requirePermApi("billEdit");
    const parsed = editInvoiceSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input" };
    const d = parsed.data;

    const old = await prisma.invoice.findUnique({
      where: { id: d.invoiceId },
      include: { items: true, payments: PAYMENTS_WITH_CHEQUE },
    });
    if (!old) return { ok: false, error: "Bill not found" };
    if (old.status === "VOIDED") return { ok: false, error: "A voided bill cannot be edited" };
    // An old bill, before or after the edit, needs the old-bills switch too.
    const oldProblem = oldBillProblem(d, can(user.access, "oldBills"));
    if (oldProblem) return { ok: false, error: oldProblem };
    if (old.isOld && !can(user.access, "oldBills")) {
      return { ok: false, error: "You don't have permission to change old bills. Ask the owner." };
    }
    const blocked = await editBlocker(prisma, old.id);
    if (blocked) return { ok: false, error: blocked };
    // A bill can be changed freely only on the day it was entered (accounting
    // P1). After that it is a document someone may already hold: correct it by
    // re-issuing (void + new bill) or with a return.
    const locked = editLockError(old);
    if (locked) return { ok: false, error: locked };
    const website = await checkWebsiteRef(d.websiteRef, user.access, old, d.confirmWebsite);
    if (!("ref" in website)) return { ok: false, ...website };

    const built = await buildLines(d.items, costsAtSale(old.items));
    if ("error" in built) return { ok: false, error: built.error };
    const { lines } = built;
    const location = await resolveLocation(d.locationId);
    if (!location) return { ok: false, error: "That stock location no longer exists. Refresh the page." };

    // Stock check: the old bill's quantities are about to return — but only
    // count them if they were sold from the location this bill now uses (and
    // took stock at all: an old paper bill never did).
    if (!d.isOld && !d.confirmShortStock) {
      const shortStock = await findShortStock(lines, location, returningStock(old.items, old.isOld, location.id));
      if (shortStock.length > 0) return { ok: false, shortStock };
    }
    const shortErr = shortStockError(d, user.role);
    if (shortErr) return { ok: false, error: shortErr };

    if (!d.confirmBelowCost) {
      const below = belowCostNames(lines);
      if (below.length > 0) return { ok: false, belowCost: below };
    }

    const customer = await prisma.customer.findUnique({ where: { id: d.customerId } });
    if (!customer) return { ok: false, error: "Customer not found." };

    const linesTotal = billTotal(lines);
    const disc = discountFor(linesTotal, d.discountRs);
    if ("error" in disc) return { ok: false, error: disc.error };
    const discountBps = 0;
    const discountPaisa = disc.paisa;
    const newTotal = linesTotal - discountPaisa;
    const receivedPaisa = d.payments.reduce((s, p) => s + rupeesToPaisa(p.amountRs), 0);
    if (receivedPaisa > newTotal) return { ok: false, error: "Payments are more than the bill total." };
    const udhaarPaisa = newTotal - receivedPaisa;
    // A record-only old bill charges nobody, so the Cash Sale rule does not apply.
    const cashErr = d.recordOnly ? null : cashSaleError(customer.isCashCustomer, udhaarPaisa);
    if (cashErr) return { ok: false, error: cashErr };

    const sameOldBill = await sameOldBillWarning(d, old);
    if (sameOldBill) return { ok: false, sameOldBill };

    if (d.isOld && !d.confirmOldMoney && !sameOldMoney(old, toPaymentInputs(d.payments), dateFromInput(d.date) ?? old.date)) {
      const oldMoney = await oldBillMoneyWarning(dateFromInput(d.date) ?? old.date, d.payments.map((p) => ({ ...p, amountPaisa: rupeesToPaisa(p.amountRs) })));
      if (oldMoney) return { ok: false, oldMoney };
    }

    // Credit limit: swap the old bill's outstanding for the new one.
    if (!d.isOld && !d.confirmOverLimit && udhaarPaisa > 0 && customer.creditLimitPaisa > 0 && !customer.isCashCustomer) {
      const current = await getCustomerBalance(customer.id);
      const projected = current - owedOnOldBill(old, customer.id) + udhaarPaisa;
      if (projected > customer.creditLimitPaisa) {
        return {
          ok: false,
          creditWarning: `${customer.name} would owe ${formatPKR(projected)}, over their ${formatPKR(
            customer.creditLimitPaisa
          )} credit limit.`,
        };
      }
    }

    const primaryMethod =
      udhaarPaisa > 0 && receivedPaisa === 0 ? "UDHAAR" : d.payments[0]?.method ?? (udhaarPaisa > 0 ? "UDHAAR" : "CASH");

    // Editing may move the bill to a different day. `newDate` dates the new
    // rows; the reversal below is dated to the OLD bill's day so each day's cash
    // book nets to zero instead of the reversal landing in a different month.
    // The same day picked again keeps the bill's own time, so nothing looks moved.
    const picked = dateFromInput(d.date) ?? old.date;
    const newDate = dateInputValue(picked) === dateInputValue(old.date) ? old.date : picked;
    const closed =
      (await closedPeriodError(old.date, `Bill #${old.number}`)) ?? (await closedPeriodError(newDate, `Bill #${old.number}`));
    if (closed) return { ok: false, error: closed };

    // Same payments on the same day: leave the money alone. Re-writing it would
    // add a "reversed / received again" pair to the cash book for every edit.
    const newPayments = toPaymentInputs(d.payments);
    const refused = await prisma.$transaction(async (tx): Promise<{ error?: string; shortStock?: ShortStock[]; websiteWarning?: string } | null> => {
      // Hold the bill, then read it again: someone else may have just edited or
      // voided it, and reversing the payments read above would undo theirs twice.
      await lockBill(tx, old.id);
      const was = await tx.invoice.findUnique({ where: { id: old.id }, include: { items: true, payments: true } });
      if (!was) return { error: "Bill not found" };
      if (was.status === "VOIDED") return { error: "This bill was just voided, so it cannot be edited." };
      const blockedNow = (await editBlocker(tx, old.id)) ?? (await closedPeriodError(was.date, `Bill #${old.number}`, tx));
      if (blockedNow) return { error: blockedNow };
      // Goods that came back stay sold on this bill, to this customer.
      await lockCustomer(tx, was.customerId);
      const returned = await returnsBlockingEdit(tx, was, { customerId: d.customerId, recordOnly: d.recordOnly, lines, totalPaisa: newTotal });
      if (returned) return { error: returned };
      const moneyUnchanged = newDate.getTime() === was.date.getTime() && sameMoney(was.payments, newPayments);

      // Checked again with the products held, as in createInvoice.
      await lockProducts(tx, [...lines, ...was.items].map((l) => l.productId));
      if (!d.isOld && !d.confirmShortStock) {
        const shortStock = await findShortStock(lines, location, returningStock(was.items, was.isOld, location.id), tx);
        if (shortStock.length > 0) return { shortStock };
      }
      if (website.ref && website.ref !== old.websiteRef && !d.confirmWebsite) {
        await lockWebsiteRef(tx, website.ref);
        const websiteWarning = await otherBillsWarning(tx, website.ref, old.id);
        if (websiteWarning) return { websiteWarning };
      }

      await checkBillCheques(tx, newPayments, old.id);

      // 1) reverse old money — the cheque this bill created never really existed,
      //    so it is removed rather than bounced.
      if (!moneyUnchanged) {
        await reverseInvoiceMoney(tx, was.payments, {
          note: `Bill #${old.number} edited`,
          chequeAction: "delete",
          date: was.date,
        });
        await tx.invoicePayment.deleteMany({ where: { invoiceId: old.id } });
      }

      // 2) clear old lines/stock — allowed only on the day the bill was entered
      await tx.stockMovement.deleteMany({ where: { invoiceId: old.id } });
      if (!was.isOld) {
        await returnColorless(tx, old.number, was.items, await restoreColors(tx, was.items));
        // A deleted product shows again when some of it comes back (an old bill takes none).
        const sold = (items: { productId: string | null; qtyMilli: number }[], id: string) =>
          items.reduce((s, i) => s + (i.productId === id ? i.qtyMilli : 0), 0);
        const ids = [...new Set(was.items.flatMap((i) => (i.productId ? [i.productId] : [])))];
        await showProductsAgain(tx, ids.filter((id) => (d.isOld ? 0 : sold(lines, id)) < sold(was.items, id)));
      }
      await tx.invoiceItem.deleteMany({ where: { invoiceId: old.id } });

      // 3) apply the new bill (same number)
      await tx.invoice.update({
        where: { id: old.id },
        data: {
          customerId: d.customerId,
          method: primaryMethod,
          notes: d.notes || null,
          websiteRef: website.ref,
          date: newDate,
          isOld: d.isOld,
          oldBillNo: d.isOld ? d.oldBillNo || null : null,
          status: d.recordOnly ? "RECORD" : "ACTIVE",
          discountBps,
          discountPaisa,
          items: { create: billItemRows(lines, location.id) },
        },
      });

      if (!d.isOld) await writeSaleStock(tx, old.id, lines, location.id);
      const products = [...lines, ...was.items].map((l) => l.productId);
      await refreshLastPrices(tx, d.customerId, products);
      if (was.customerId !== d.customerId) {
        await refreshLastPrices(tx, was.customerId, products);
      }
      if (was.customerId !== d.customerId || d.recordOnly) {
        // Payments received against this bill were the first customer's money: they
        // stay on that account as an advance, and must not pay someone else's bill.
        // A record-only bill charges nothing, so it lets go of them too.
        await tx.paymentAllocation.deleteMany({ where: { invoiceId: old.id } });
      } else {
        // A bill made smaller keeps only what it still owes; the rest is advance.
        await moveBillPayments(tx, { fromId: old.id, toId: old.id, customerId: d.customerId, owingPaisa: udhaarPaisa });
      }

      if (!moneyUnchanged) {
        await writeInvoicePayments(
          tx,
          {
            invoiceId: old.id,
            invoiceNumber: old.number,
            customerName: customer.name,
            note: `Invoice #${old.number} (edited)`,
            date: newDate,
            keepAccounts: accountsOn(was),
          },
          newPayments
        );
      }
      await changeOutsideCosts(tx, { id: old.id, number: old.number, oldDate: was.date, date: newDate }, lines, accountsOn(was));
      return null;
    }, TX_OPTIONS);
    if (refused) return { ok: false, ...refused };

    await audit(
      { id: user.id, username: user.username },
      "INVOICE_EDIT",
      "Invoice",
      old.id,
      `Edited ${d.isOld ? "old bill" : "bill"} #${old.number} (${customer.name}) — now ${formatPKR(newTotal)}${
        discountPaisa ? ` after ${formatPKR(discountPaisa)} discount` : ""
      }${
        d.recordOnly ? " (record only)" : ""
      }${outsideCostTotal(lines) ? ` — ${formatPKR(outsideCostTotal(lines))} paid out for outside items` : ""}${d.confirmShortStock ? ` — sold past stock: ${d.shortStockReason}` : ""}`
    );
    // The website order's own history: its bill changed, or was linked or unlinked.
    const actor = { id: user.id, username: user.username };
    if (old.websiteRef && old.websiteRef !== website.ref) {
      await audit(actor, "ONLINE_UNLINK", "WebsiteOrder", old.websiteRef, `Bill #${old.number} unlinked from website order ${old.websiteRef}`);
    }
    if (website.ref && old.websiteRef !== website.ref) {
      await audit(actor, "ONLINE_LINK", "WebsiteOrder", website.ref, `Bill #${old.number} linked to website order ${website.ref}`);
    } else if (website.ref) {
      await audit(actor, "ONLINE_BILL_EDIT", "WebsiteOrder", website.ref, `Bill #${old.number} edited — now ${formatPKR(newTotal)}`);
    }
    revalidatePath("/online-orders", "layout");

    revalidatePath("/billing");
    revalidatePath("/products");
    revalidatePath("/customers");
    return { ok: true, invoiceId: old.id, number: old.number };
}, (error) => ({ ok: false as const, error }));
}

// --- Improvement 2: void a bill -------------------------------------------
const voidSchema = z.object({
  invoiceId: z.string().min(1),
  reason: z.string().min(1, "Give a reason"),
});

export async function voidInvoice(formData: FormData): Promise<{ ok: boolean; error?: string }> {
  return safeAction(async () => {
    const user = await requirePermApi("billVoid");
    const parsed = voidSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const { invoiceId, reason } = parsed.data;
    if (!can(user.access, "oldBills")) {
      const bill = await prisma.invoice.findUnique({ where: { id: invoiceId }, select: { isOld: true } });
      if (bill?.isOld) return { ok: false, error: "You don't have permission to change old bills. Ask the owner." };
    }

    // Stock back (not for an old bill: it never took any), money reversed (dated
    // to the bill's day), cheques handled, the source quotation re-opened — or
    // refused, writing nothing (see voidInvoiceTx).
    const result = await prisma.$transaction(
      (tx) => voidInvoiceTx(tx, invoiceId, { userId: user.id, reason }),
      TX_OPTIONS
    );
    if (!result.ok) return { ok: false, error: result.error };

    await audit(
      { id: user.id, username: user.username },
      "INVOICE_VOID",
      "Invoice",
      invoiceId,
      `Voided bill #${result.number} (${result.customerName}) — ${reason}`
    );
    if (result.websiteRef) {
      await audit({ id: user.id, username: user.username }, "ONLINE_BILL_VOID", "WebsiteOrder", result.websiteRef, `Bill #${result.number} voided — ${reason}`);
      revalidatePath("/online-orders", "layout");
    }

    revalidatePath("/billing");
    revalidatePath("/products");
    revalidatePath("/customers");
    revalidatePath("/quotations");
    return { ok: true };
}, (error) => ({ ok: false, error }));
}
