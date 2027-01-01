// Copying website orders and products into this database, and, when the owner has switched
// it on, stock counts the other way. Bills and stock here are never touched. If the website is down, everything here keeps
// working, and the next read picks up from the last change it saw.
import { prisma } from "@/lib/prisma";
import { WebsiteError, fetchOrders, fetchProducts, type WebsiteOrderData } from "./client";
import { getConnection } from "./connection";
import { copyStock } from "./stock-copy";

export { getConnection };

const CONNECTION = { id: "default" } as const;
const AUTO_GAP_MS = 50_000; // however many screens are open, read at most about once a minute
const RUN_MS = 40_000; // stop in good time; the next run carries on
const PRODUCTS_EVERY_MS = 6 * 3_600_000;
const STOCK_EVERY_MS = 10 * 60_000;
// An order saved on the website a moment before another can carry a slightly later
// time, or the other way round. Reading a little again makes sure none slips through.
const OVERLAP_MS = 2 * 60_000;

const row = (o: WebsiteOrderData) => ({
  ref: o.ref,
  status: o.status,
  fulfilment: o.fulfilment,
  payment: o.payment,
  customerName: o.customerName,
  customerPhone: o.customerPhone,
  city: o.city,
  address: o.address,
  note: o.note,
  subtotalPaisa: o.subtotalPaisa,
  shippingPaisa: o.shippingPaisa,
  totalPaisa: o.totalPaisa,
  discountPaisa: o.discountPaisa,
  paidPaisa: o.paidPaisa,
  refundedPaisa: o.refundedPaisa,
  courier: o.courier,
  tracking: o.tracking,
  items: o.items,
  slips: o.slips,
  placedAt: new Date(o.placedAt),
  websiteUpdatedAt: new Date(o.updatedAt),
});

/** Saves one page. An order already here is updated, never added twice. */
export async function saveOrders(orders: WebsiteOrderData[]): Promise<number> {
  if (!orders.length) return 0;
  const have = new Map(
    (await prisma.websiteOrder.findMany({ where: { ref: { in: orders.map((o) => o.ref) } }, select: { ref: true, websiteUpdatedAt: true, customerPhone: true, discountPaisa: true, paidPaisa: true, refundedPaisa: true, courier: true, tracking: true } })).map((o) => [o.ref, o])
  );
  const added = await prisma.websiteOrder.createMany({ data: orders.filter((o) => !have.has(o.ref)).map(row), skipDuplicates: true });
  const changed = orders.filter((o) => {
    const mine = have.get(o.ref);
    if (!mine) return false;
    const age = Date.parse(o.updatedAt) - mine.websiteUpdatedAt.getTime();
    // The same order, but telling us something else: a new key now hides or shows customer
    // details, or the website was updated and now sends what it used to leave out.
    const differs = (["customerPhone", "discountPaisa", "paidPaisa", "refundedPaisa", "courier", "tracking"] as const).some((k) => o[k] !== mine[k]);
    return age > 0 || (age === 0 && differs);
  });
  // Staff decisions (closed, accepted, notes) are not in `row`, so they stay.
  await prisma.$transaction(changed.map((o) => prisma.websiteOrder.update({ where: { ref: o.ref }, data: row(o) })));
  return added.count;
}

/** True once the whole list has been copied. */
async function readProducts(site: { url: string; key: string }): Promise<boolean> {
  const started = new Date();
  let after: string | null = null;
  for (let page = 0; page < 100; page++) {
    const p = await fetchProducts(site, after);
    if (p.products.length) {
      const json = JSON.stringify(p.products);
      await prisma.$executeRaw`
        INSERT INTO "WebsiteProduct" ("code", "brand", "model", "name", "pricePaisa", "stockQty", "isOnline", "counted", "seenAt")
        SELECT x."code", x."brand", x."model", x."name", x."pricePaisa", x."stockQty", x."isOnline", x."counted", ${started}::timestamp
        FROM jsonb_to_recordset(${json}::jsonb) AS x("code" text, "brand" text, "model" text, "name" text, "pricePaisa" int, "stockQty" int, "isOnline" boolean, "counted" boolean)
        ON CONFLICT ("code") DO UPDATE SET
          "brand" = EXCLUDED."brand", "model" = EXCLUDED."model", "name" = EXCLUDED."name", "pricePaisa" = EXCLUDED."pricePaisa",
          "stockQty" = EXCLUDED."stockQty", "isOnline" = EXCLUDED."isOnline", "counted" = EXCLUDED."counted", "seenAt" = EXCLUDED."seenAt"`;
    }
    if (!p.more || !p.next) {
      // Not on the website any more. Kept as "not online" so old orders still find their match.
      await prisma.websiteProduct.updateMany({ where: { seenAt: { lt: started } }, data: { isOnline: false, stockQty: 0 } });
      await prisma.websiteConnection.update({ where: CONNECTION, data: { productsAt: started } });
      return true;
    }
    after = p.next;
  }
  return false;
}

export type SyncResult = { ran: boolean; added: number; error?: string; stock?: string };

/**
 * Reads what changed on the website. `force` is the Refresh button; otherwise it does
 * nothing when another screen has just done it. Never throws: a fault is saved for the
 * Connection page and returned. `stock` sends stock counts now, if the owner allows it.
 */
export async function syncWebsite({ force = false, products = false, stock = false } = {}): Promise<SyncResult> {
  const c = await getConnection();
  if (!c?.enabled || !c.url || !c.key) return { ran: false, added: 0 };
  const claimed = await prisma.websiteConnection.updateMany({
    where: { ...CONNECTION, enabled: true, OR: [{ lastTryAt: null }, { lastTryAt: { lt: new Date(Date.now() - (force ? 3_000 : AUTO_GAP_MS)) } }] },
    data: { lastTryAt: new Date() },
  });
  if (claimed.count !== 1) return { ran: false, added: 0 };

  const deadline = Date.now() + RUN_MS;
  let added = 0;
  let complete = false;
  let said: string | undefined;
  const send = c.sendStock && (stock || !c.stockSentAt || Date.now() - c.stockSentAt.getTime() > STOCK_EVERY_MS);
  try {
    // Products come before orders on purpose. An order placed after this read changes the
    // website's count, so the website refuses the count we send for that product; an order
    // placed before it is in the orders read next. Either way no piece is offered twice.
    const listed = (products || send || !c.productsAt || Date.now() - c.productsAt.getTime() > PRODUCTS_EVERY_MS) && (await readProducts(c));
    let after = c.cursorAt ? new Date(c.cursorAt.getTime() - OVERLAP_MS) : null;
    let id = "";
    for (;;) {
      const page = await fetchOrders(c, { from: c.startDate, after, id });
      added += await saveOrders(page.orders);
      if (page.next) {
        after = new Date(page.next.after);
        id = page.next.id;
        // Only while the settings are the ones this run began with: the owner may have
        // changed the start date meanwhile, which asks for everything again.
        await prisma.websiteConnection.updateMany({
          where: { ...CONNECTION, url: c.url, startDate: c.startDate, ...(c.cursorAt && { cursorAt: { not: null } }) },
          data: { cursorAt: after, cursorId: id },
        });
      }
      complete = !page.more || !page.next;
      if (complete || Date.now() > deadline) break;
    }
    // Never on half a list: an order not read yet would be sold a second time.
    if (send && listed && complete) said = await copyStock(c);
    await prisma.websiteConnection.update({ where: CONNECTION, data: { lastOkAt: new Date(), lastError: null } });
    return { ran: true, added, stock: said };
  } catch (e) {
    if (!(e instanceof WebsiteError)) console.error("[website] sync failed", e);
    const error = e instanceof WebsiteError ? e.message : "Something went wrong while saving website orders. The next try starts from the same place.";
    await prisma.websiteConnection.update({ where: CONNECTION, data: { lastError: error } });
    // One line per fault, not one a minute for as long as it lasts.
    if (c.lastError !== error) await prisma.websiteSyncError.create({ data: { message: error } });
    await prisma.websiteSyncError.deleteMany({ where: { at: { lt: new Date(Date.now() - 90 * 86_400_000) } } });
    return { ran: true, added, error };
  }
}
