// Talking to the website. Everything is a read except sendStock, which sends product codes
// and whole-number stock counts when the owner has switched that on. Nothing about costs,
// ledgers, balances or customers is ever sent.
import { z } from "zod";

const int = z.number().int();
const when = z.iso.datetime();

const orderSchema = z.object({
  ref: z.string().min(1).max(40),
  status: z.string().max(30),
  fulfilment: z.string().max(30),
  payment: z.string().max(30),
  customerName: z.string(),
  customerPhone: z.string(),
  city: z.string(),
  address: z.string(),
  note: z.string(),
  subtotalPaisa: int,
  shippingPaisa: int,
  totalPaisa: int,
  // A website that has not been updated yet leaves these out.
  discountPaisa: int.default(0),
  paidPaisa: int.default(0),
  refundedPaisa: int.default(0),
  courier: z.string().default(""),
  tracking: z.string().default(""),
  placedAt: when,
  updatedAt: when,
  items: z.array(z.object({ code: z.string(), brand: z.string(), model: z.string(), name: z.string(), qty: int, unitPricePaisa: int })),
  slips: z.array(z.object({ number: int, madeAt: when, cancelled: z.boolean(), items: z.array(z.object({ code: z.string(), qty: int })) })),
});
const ordersPage = z.object({ orders: z.array(orderSchema), more: z.boolean(), next: z.object({ after: when, id: z.string() }).nullable() });
export type WebsiteOrderData = z.infer<typeof orderSchema>;

const productsPage = z.object({
  products: z.array(z.object({ code: z.string().min(1), brand: z.string(), model: z.string(), name: z.string(), pricePaisa: int.nullable(), stockQty: int, isOnline: z.boolean(), counted: z.boolean().default(true) })),
  more: z.boolean(),
  next: z.string().nullable(),
});

const inquiriesAnswer = z.object({
  inquiries: z.array(z.object({ ref: z.string(), kind: z.string(), status: z.string(), madeAt: when, items: z.array(z.object({ code: z.string(), name: z.string(), qty: int })) })),
});
export type WebsiteInquiry = z.infer<typeof inquiriesAnswer>["inquiries"][number];
const stockAnswer = z.object({ changed: int, skipped: int });

/** A sentence the shop can act on. */
export class WebsiteError extends Error {}

const isLocal = (h: string) => ["localhost", "127.0.0.1", "[::1]"].includes(h);

/** "abdullahsons.com/admin" → "https://abdullahsons.com". Null when it isn't an address. */
export function websiteOrigin(text: string): string | null {
  const t = text.trim();
  try {
    const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
    // The key travels in the request, so plain http is only for a test copy on this computer.
    if (u.username || (u.protocol !== "https:" && !isLocal(u.hostname))) return null;
    return u.hostname.includes(".") || isLocal(u.hostname) ? u.origin : null;
  } catch {
    return null;
  }
}

type Site = { url: string; key: string };

async function ask<T>(site: Site, path: string, query: Record<string, string>, schema: z.ZodType<T>, body?: object): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${site.url}/api/software/${path}?${new URLSearchParams(query)}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${site.key}`, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
      cache: "no-store",
      redirect: "manual", // never carry the key to another address
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new WebsiteError("Can't reach the website. It may be down, or this computer may be offline.");
  }
  if (res.status === 401) throw new WebsiteError("The website refused the key. Make a new key on the website and paste it here.");
  if (res.status === 403) throw new WebsiteError("This key may not set stock counts. On the website, make a new key with that ticked and paste it here.");
  if (res.status === 429) throw new WebsiteError("The website is blocking us after too many wrong keys. Wait 15 minutes.");
  if (res.status >= 300 && res.status < 400) throw new WebsiteError("The website address sends us somewhere else. Use its exact address, for example with or without www.");
  if (res.status === 404) throw new WebsiteError("This website has no orders link for the software. Check the address, or update the website first.");
  if (!res.ok) throw new WebsiteError(`The website answered with an error (${res.status}).`);
  const parsed = schema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) {
    console.error("[website] unexpected answer", path, parsed.error.issues.slice(0, 3));
    throw new WebsiteError("The website sent something the software doesn't understand. The two may need updating together.");
  }
  return parsed.data;
}

export const fetchOrders = (site: Site, query: { from?: Date | null; after?: Date | null; id?: string }) =>
  ask(
    site,
    "orders",
    {
      ...(query.from ? { from: query.from.toISOString() } : {}),
      ...(query.after ? { after: query.after.toISOString(), id: query.id ?? "" } : {}),
    },
    ordersPage
  );

export const fetchProducts = (site: Site, after: string | null) => ask(site, "products", after ? { after } : {}, productsPage);

/** What people are asking the website for, without who asked. */
export const fetchInquiries = async (site: Site) => (await ask(site, "inquiries", {}, inquiriesAnswer)).inquiries;

/** Sets counts on the website. `was` is the count we worked from: if it moved since, the website leaves that product alone. */
export const sendStock = (site: Site, counts: { code: string; was: number; qty: number }[]) => ask(site, "stock", {}, stockAnswer, { counts });
