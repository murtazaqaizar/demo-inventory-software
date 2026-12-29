// Reading from the website. GET only: there is no code here that could change it, and
// nothing about costs, ledgers or balances is ever sent (only the key and a position).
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
  placedAt: when,
  updatedAt: when,
  items: z.array(z.object({ code: z.string(), brand: z.string(), model: z.string(), name: z.string(), qty: int, unitPricePaisa: int })),
  slips: z.array(z.object({ number: int, madeAt: when, cancelled: z.boolean(), items: z.array(z.object({ code: z.string(), qty: int })) })),
});
const ordersPage = z.object({ orders: z.array(orderSchema), more: z.boolean(), next: z.object({ after: when, id: z.string() }).nullable() });
export type WebsiteOrderData = z.infer<typeof orderSchema>;

const productsPage = z.object({
  products: z.array(z.object({ code: z.string().min(1), brand: z.string(), model: z.string(), name: z.string(), pricePaisa: int.nullable(), stockQty: int, isOnline: z.boolean() })),
  more: z.boolean(),
  next: z.string().nullable(),
});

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

async function get<T>(site: { url: string; key: string }, path: string, query: Record<string, string>, schema: z.ZodType<T>): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${site.url}/api/software/${path}?${new URLSearchParams(query)}`, {
      headers: { authorization: `Bearer ${site.key}` },
      cache: "no-store",
      redirect: "manual", // never carry the key to another address
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new WebsiteError("Can't reach the website. It may be down, or this computer may be offline.");
  }
  if (res.status === 401) throw new WebsiteError("The website refused the key. Make a new key on the website and paste it here.");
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

export const fetchOrders = (site: { url: string; key: string }, query: { from?: Date | null; after?: Date | null; id?: string }) =>
  get(
    site,
    "orders",
    {
      ...(query.from ? { from: query.from.toISOString() } : {}),
      ...(query.after ? { after: query.after.toISOString(), id: query.id ?? "" } : {}),
    },
    ordersPage
  );

export const fetchProducts = (site: { url: string; key: string }, after: string | null) => get(site, "products", after ? { after } : {}, productsPage);
