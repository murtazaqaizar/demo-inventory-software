import { ForbiddenError, requirePermApi } from "@/lib/guards";
import { countNotEntered, ordersVersion } from "@/lib/website/orders";
import { syncWebsite } from "@/lib/website/sync";

export const maxDuration = 60;

// Open screens ask this once a minute. syncWebsite reads the website at most about
// once a minute in total, however many screens are open.
export async function POST() {
  try {
    await requirePermApi("onlineOrders");
  } catch (e) {
    if (e instanceof ForbiddenError) return Response.json({ error: e.message }, { status: 403 });
    throw e;
  }
  const { ran, error } = await syncWebsite();
  const [notEntered, version] = await Promise.all([countNotEntered(), ordersVersion()]);
  return Response.json({ ok: ran && !error, notEntered, version });
}
