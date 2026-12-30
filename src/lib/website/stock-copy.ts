// Stock counts from this software to the website. Off until the owner switches it on.
import { prisma } from "@/lib/prisma";
import { MILLI } from "@/lib/qty";
import { sendStock } from "./client";
import { waitingByProduct, websiteStock } from "./orders";

export type WebCount = { code: string; productId: string; stockQty: number };
const CHUNK = 1000; // the most the website takes at once

/**
 * The counts that should change. `freeMilli` is our stock less what website orders still need.
 * Two website products that are one product here are left out: each would offer the same pieces.
 */
export function countsToSend(web: WebCount[], freeMilli: Map<string, number>, keep: number) {
  const uses = new Map<string, number>();
  for (const w of web) uses.set(w.productId, (uses.get(w.productId) ?? 0) + 1);
  const single = web.filter((w) => uses.get(w.productId) === 1);
  return {
    shared: web.length - single.length,
    counts: single.flatMap((w) => {
      const qty = Math.max(0, Math.floor((freeMilli.get(w.productId) ?? 0) / MILLI) - keep);
      return qty === w.stockQty ? [] : [{ code: w.code, was: w.stockQty, qty }];
    }),
  };
}

/** What a copy would do now, from the last website list we read. */
export async function planStock(c: { stockLocationId: string | null; keepForCounter: number }) {
  const web = (await prisma.websiteProduct.findMany({ where: { productId: { not: null }, counted: true, isOnline: true }, select: { code: true, productId: true, stockQty: true } })) as WebCount[];
  const [stock, waiting] = await Promise.all([websiteStock([...new Set(web.map((w) => w.productId))], c.stockLocationId), waitingByProduct()]);
  const free = new Map(web.map((w) => [w.productId, (stock.get(w.productId) ?? 0) - (waiting.get(w.productId) ?? 0)]));
  return countsToSend(web, free, c.keepForCounter);
}

/** Sends the counts and says what happened. Only syncWebsite calls this, straight after it has read products and orders. */
export async function copyStock(c: { url: string; key: string; stockLocationId: string | null; keepForCounter: number }): Promise<string> {
  const { counts, shared } = await planStock(c);
  let changed = 0;
  let skipped = 0;
  for (let i = 0; i < counts.length; i += CHUNK) {
    const part = counts.slice(i, i + CHUNK);
    const r = await sendStock(c, part);
    changed += r.changed;
    skipped += r.skipped;
    // Our copy of the list, so the comparison page is right at once. If the website skipped
    // some, we can't tell which, so the next read of the list brings the true numbers.
    if (!r.skipped) await prisma.$executeRaw`UPDATE "WebsiteProduct" w SET "stockQty" = x."qty" FROM jsonb_to_recordset(${JSON.stringify(part)}::jsonb) AS x("code" text, "qty" int) WHERE w."code" = x."code"`;
  }
  const result = [
    changed ? `${changed} count${changed === 1 ? "" : "s"} changed on the website` : "Every count already agreed",
    skipped ? `${skipped} left for the next time, because the website changed meanwhile` : "",
    shared ? `${shared} left out, because two website products are one product here` : "",
  ].filter(Boolean).join(". ") + ".";
  await prisma.websiteConnection.update({ where: { id: "default" }, data: { stockSentAt: new Date(), stockResult: result } });
  return result;
}
