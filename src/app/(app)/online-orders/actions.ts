"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { SaveRefused, safeAction } from "@/lib/action-errors";
import { TX_OPTIONS } from "@/lib/tx";
import { requireOwnerApi, requirePermApi } from "@/lib/guards";
import { audit } from "@/lib/audit";
import { dayStart } from "@/lib/dates";
import { loadTallied } from "@/lib/website/orders";
import { lockWebsiteRef } from "@/lib/website/bill-ref";
import { lockBill } from "@/lib/billing-effects";
import { getConnection, syncWebsite } from "@/lib/website/sync";
import { websiteOrigin } from "@/lib/website/client";
import { pkPhone } from "@/lib/website/tally";

// Nothing in this file changes a bill's goods or money, or stock here. Linking only writes
// the website order's number on the bill. Only copyStockNow changes the website: its counts.

export type Result = { ok: boolean; error?: string; message?: string; confirm?: string };

const fail = (error: string): Result => ({ ok: false, error });
const done = (message?: string): Result => {
  revalidatePath("/online-orders", "layout");
  return { ok: true, message };
};
const reasonText = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 300) : "");

export async function linkBill(ref: string, billNumber: number, confirmed = false): Promise<Result> {
  return safeAction(async () => {
    const user = await requirePermApi("onlineTally");
    const [order, bill] = await Promise.all([
      prisma.websiteOrder.findUnique({ where: { ref: String(ref) }, select: { ref: true } }),
      Number.isInteger(billNumber) && billNumber > 0 && billNumber < 2 ** 31
        ? prisma.invoice.findUnique({ where: { number: billNumber }, select: { id: true, number: true, status: true, websiteRef: true, customer: { select: { name: true } } } })
        : null,
    ]);
    if (!order) return fail("Website order not found.");
    if (!bill) return fail("There is no bill with that number.");
    if (bill.status === "VOIDED") return fail(`Bill #${bill.number} is voided.`);
    if (bill.websiteRef === ref) return fail(`Bill #${bill.number} is already linked to this order.`);
    if (bill.websiteRef) return fail(`Bill #${bill.number} is linked to ${bill.websiteRef}. Unlink it there first.`);
    const others = await prisma.$transaction(async (tx) => {
      // The bill first, then the order, as when a bill is saved. With the order held, a bill
      // someone else is making for it right now is seen here, or this one is seen there.
      await lockBill(tx, bill.id);
      await lockWebsiteRef(tx, ref);
      const others = confirmed ? [] : await tx.invoice.findMany({ where: { websiteRef: ref, status: { not: "VOIDED" } }, select: { number: true }, orderBy: { number: "asc" } });
      if (others.length) return others;
      const linked = await tx.invoice.updateMany({ where: { id: bill.id, websiteRef: null, status: { not: "VOIDED" } }, data: { websiteRef: ref } });
      if (linked.count !== 1) throw new SaveRefused("Someone else just changed that bill. Refresh the page.");
      return [];
    }, TX_OPTIONS);
    if (others.length) {
      return { ok: false, confirm: `This order already has bill ${others.map((o) => `#${o.number}`).join(", ")}. Link bill #${bill.number} too, as the rest of the same order?` };
    }
    await audit(user, "ONLINE_LINK", "WebsiteOrder", ref, `Bill #${bill.number} (${bill.customer.name}) linked to website order ${ref}`);
    return done(`Bill #${bill.number} linked.`);
  }, fail);
}

export async function unlinkBill(ref: string, invoiceId: string): Promise<Result> {
  return safeAction(async () => {
    const user = await requirePermApi("onlineTally");
    const bill = await prisma.invoice.findFirst({ where: { id: String(invoiceId), websiteRef: String(ref) }, select: { id: true, number: true } });
    if (!bill) return fail("That bill is not linked to this order. Refresh the page.");
    await prisma.invoice.updateMany({ where: { id: bill.id, websiteRef: ref }, data: { websiteRef: null } });
    await audit(user, "ONLINE_UNLINK", "WebsiteOrder", ref, `Bill #${bill.number} unlinked from website order ${ref}`);
    return done(`Bill #${bill.number} unlinked.`);
  }, fail);
}

export async function closeOrder(ref: string, reason: string): Promise<Result> {
  return safeAction(async () => {
    const user = await requirePermApi("onlineTally");
    const why = reasonText(reason);
    if (why.length < 3) return fail("Write why this order needs no bill.");
    const n = await prisma.websiteOrder.updateMany({ where: { ref: String(ref), closedAt: null }, data: { closedReason: why, closedBy: user.name ?? user.username, closedAt: new Date() } });
    if (n.count !== 1) return fail("This order is already marked. Refresh the page.");
    await audit(user, "ONLINE_CLOSE", "WebsiteOrder", ref, `Website order ${ref} marked as not needed — ${why}`);
    return done("Marked as not needed.");
  }, fail);
}

export async function reopenOrder(ref: string): Promise<Result> {
  return safeAction(async () => {
    const user = await requirePermApi("onlineTally");
    const n = await prisma.websiteOrder.updateMany({ where: { ref: String(ref), closedAt: { not: null } }, data: { closedReason: null, closedBy: null, closedAt: null } });
    if (n.count !== 1) return fail("This order is not marked. Refresh the page.");
    await audit(user, "ONLINE_REOPEN", "WebsiteOrder", ref, `Website order ${ref} put back on the tally`);
    return done("Back on the tally.");
  }, fail);
}

export async function saveTallyNote(ref: string, note: string): Promise<Result> {
  return safeAction(async () => {
    await requirePermApi("onlineTally");
    await prisma.websiteOrder.update({ where: { ref: String(ref) }, data: { tallyNote: String(note).trim().slice(0, 1000) } });
    return done("Saved.");
  }, fail);
}

/** Owner only. `mark` is what was on screen: if anything changed since, nothing is accepted. */
export async function acceptDifference(ref: string, mark: string, reason: string): Promise<Result> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const why = reasonText(reason);
    if (why.length < 3) return fail("Write why this difference is fine.");
    const [row] = await loadTallied({ ref: String(ref) });
    if (!row || row.tally.state === "OPEN" || !row.tally.conflicts.length) return fail("There is no difference to accept.");
    if (row.tally.mark !== mark) return fail("The differences changed since you opened this page. Refresh and look again.");
    await prisma.websiteOrder.update({ where: { ref }, data: { acceptedMark: mark, acceptedReason: why, acceptedBy: user.name ?? user.username, acceptedAt: new Date() } });
    await audit(user, "ONLINE_ACCEPT", "WebsiteOrder", ref, `Difference accepted on website order ${ref} — ${why} (${row.tally.conflicts.map((c) => c.text).join(" ")})`);
    return done("Accepted. If anything changes, it comes back.");
  }, fail);
}

export async function undoAccept(ref: string): Promise<Result> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    await prisma.websiteOrder.update({ where: { ref: String(ref) }, data: { acceptedMark: null, acceptedReason: null, acceptedBy: null, acceptedAt: null } });
    await audit(user, "ONLINE_ACCEPT_UNDO", "WebsiteOrder", ref, `Difference on website order ${ref} no longer accepted`);
    return done();
  }, fail);
}

/** The Refresh button. */
export async function refreshOrders(products = false): Promise<Result> {
  return safeAction(async () => {
    await requirePermApi("onlineOrders");
    const res = await syncWebsite({ force: true, products: products === true });
    revalidatePath("/online-orders", "layout");
    if (res.error) return fail(res.error);
    if (!res.ran) return { ok: true, message: "Just refreshed." };
    return { ok: true, message: res.added ? `${res.added} new order${res.added > 1 ? "s" : ""}.` : "Up to date." };
  }, fail);
}

export async function addCustomerFromOrder(ref: string): Promise<Result> {
  return safeAction(async () => {
    const user = await requirePermApi("customerEdit");
    await requirePermApi("onlineOrders");
    const order = await prisma.websiteOrder.findUnique({ where: { ref: String(ref) } });
    if (!order) return fail("Website order not found.");
    if (!order.customerPhone) return fail("The website hides customer details from this software.");
    const c = await prisma.$transaction(async (tx) => {
      // Two people adding the same phone number take turns, so the second sees the first's customer.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`customer-phone:${pkPhone(order.customerPhone)}`}))`;
      const phones = await tx.customer.findMany({ where: { active: true, phone: { not: null } }, select: { name: true, phone: true } });
      const same = phones.find((c) => pkPhone(c.phone) === pkPhone(order.customerPhone));
      if (same) throw new SaveRefused(`${same.name} already has this phone number. Refresh the page.`);
      return tx.customer.create({ data: { name: order.customerName.trim().slice(0, 120) || order.customerPhone, phone: order.customerPhone } });
    }, TX_OPTIONS);
    await audit(user, "CUSTOMER_CREATE", "Customer", c.id, `Customer ${c.name} added from website order ${ref}`);
    revalidatePath("/customers");
    return done(`${c.name} added.`);
  }, fail);
}

/** Someone looked through a day of orders. `mark` is the day as it was on screen. */
export async function checkDay(day: string, mark: string, on: boolean): Promise<Result> {
  return safeAction(async () => {
    const user = await requirePermApi("onlineTally");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day)) || String(mark).length > 100) return fail("That day is not right. Refresh the page.");
    const by = user.name ?? user.username;
    if (on) await prisma.websiteDayCheck.upsert({ where: { day }, update: { mark, by, at: new Date() }, create: { day, mark, by } });
    else await prisma.websiteDayCheck.deleteMany({ where: { day } });
    await audit(user, on ? "ONLINE_DAY_CHECK" : "ONLINE_DAY_UNCHECK", "WebsiteDay", day, `Website orders of ${day} ${on ? "marked as checked" : "no longer marked as checked"}`);
    return done();
  }, fail);
}

// --- Products ---------------------------------------------------------------

const matchSchema = z.array(z.object({ code: z.string().min(1).max(80), productId: z.string().min(1).max(40) })).min(1, "Tick at least one product.").max(10_000);

export async function saveMatches(input: unknown): Promise<Result> {
  return safeAction(async () => {
    const user = await requirePermApi("onlineMatch");
    const parsed = matchSchema.safeParse(input);
    if (!parsed.success) return fail(parsed.error.issues[0].message);
    const by = user.name ?? user.username;
    const n = await prisma.$executeRaw`
      UPDATE "WebsiteProduct" w SET "productId" = p."id", "matchedBy" = ${by}, "matchedAt" = NOW() AT TIME ZONE 'UTC'
      FROM jsonb_to_recordset(${JSON.stringify(parsed.data)}::jsonb) AS x("code" text, "productId" text)
      JOIN "Product" p ON p."id" = x."productId"
      WHERE w."code" = x."code"`;
    if (!n) return fail("Nothing was matched. Refresh the page.");
    const one = parsed.data.length === 1 ? ` (${parsed.data[0].code})` : "";
    await audit(user, "ONLINE_MATCH", "WebsiteProduct", null, `${n} website product${n > 1 ? "s" : ""} matched${one}`);
    return done(`${n} matched.`);
  }, fail);
}

export async function removeMatch(code: string): Promise<Result> {
  return safeAction(async () => {
    const user = await requirePermApi("onlineMatch");
    await prisma.websiteProduct.updateMany({ where: { code: String(code) }, data: { productId: null, matchedBy: null, matchedAt: null } });
    await audit(user, "ONLINE_UNMATCH", "WebsiteProduct", String(code), `Website product ${code} no longer matched`);
    return done("Match removed.");
  }, fail);
}

/** Owner only: makes the website's counts the same as here, now. */
export async function copyStockNow(): Promise<Result> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    if (!(await getConnection())?.sendStock) return fail("Switch on “Send stock counts” on the Connection page first.");
    const res = await syncWebsite({ force: true, stock: true });
    revalidatePath("/online-orders", "layout");
    if (res.error) return fail(res.error);
    if (!res.stock) return fail("The website was being read just now. Try again in a few seconds.");
    await audit(user, "ONLINE_STOCK", "WebsiteConnection", "default", `Stock counts copied to the website. ${res.stock}`);
    return done(res.stock);
  }, fail);
}

// --- Connection (owner) -----------------------------------------------------

const connectionSchema = z.object({
  url: z.string().max(200),
  key: z.string().trim().max(200),
  startDate: z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/, "Pick a start date."),
  stockLocationId: z.string().max(40),
  enabled: z.boolean(),
  sendStock: z.boolean(),
  keepForCounter: z.number().int("Write a whole number of pieces to keep.").min(0, "Write how many pieces to keep, 0 or more.").max(10_000),
});

export async function saveConnection(input: unknown): Promise<Result> {
  return safeAction(async () => {
    const user = await requireOwnerApi();
    const parsed = connectionSchema.safeParse(input);
    if (!parsed.success) return fail(parsed.error.issues[0].message);
    const d = parsed.data;
    const old = await getConnection();
    const url = d.url.trim() ? websiteOrigin(d.url) : "";
    if (url === null) return fail("Write the website address, like https://example.com.");
    const moved = url !== (old?.url ?? "");
    // The saved key belongs to the saved address. It is never sent to a different one.
    if (moved && old?.key && !d.key && url) return fail("You changed the website address, so paste that website's key too.");
    const key = d.key || (url ? (old?.key ?? "") : "");
    if (d.key && !/^\S{20,}$/.test(d.key)) return fail("That key is not complete. Copy it again from the website's Settings page.");
    if (d.enabled && (!url || !key)) return fail("To switch the connection on, fill in the website address and the key.");
    if (d.stockLocationId && !(await prisma.location.findUnique({ where: { id: d.stockLocationId } }))) return fail("That stock location no longer exists.");
    const startDate = d.startDate ? dayStart(d.startDate) : null;
    // A new key may show or hide customer details, so everything is read again.
    const restart = moved || !!d.key || (startDate?.getTime() ?? null) !== (old?.startDate?.getTime() ?? null);
    const data = {
      url,
      key,
      enabled: d.enabled,
      startDate,
      stockLocationId: d.stockLocationId || null,
      sendStock: d.sendStock,
      keepForCounter: d.keepForCounter,
      ...(restart ? { cursorAt: null, cursorId: "" } : {}),
      ...(moved ? { productsAt: null, lastOkAt: null } : {}),
      ...(d.enabled ? {} : { lastError: null }),
    };
    await prisma.websiteConnection.upsert({ where: { id: "default" }, update: data, create: { id: "default", ...data } });
    await audit(
      user,
      "ONLINE_CONNECTION",
      "WebsiteConnection",
      "default",
      `Website connection ${d.enabled ? "on" : "off"}${url ? ` — ${url}` : ""}${d.key ? ", new key" : ""}${startDate ? `, orders from ${d.startDate}` : ""}${d.sendStock ? `, stock counts sent, ${d.keepForCounter} kept for the counter` : ""}`
    );
    if (!d.enabled) return done("Saved. The connection is off. Orders already here stay.");
    const res = await syncWebsite({ force: true, products: moved || !!d.key });
    revalidatePath("/online-orders", "layout");
    if (res.error) return fail(`Saved, but: ${res.error}`);
    return done(res.ran ? `Connected. ${res.added} new order${res.added === 1 ? "" : "s"}.` : "Saved.");
  }, fail);
}
