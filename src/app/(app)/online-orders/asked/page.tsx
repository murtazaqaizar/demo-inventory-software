import Link from "next/link";
import { redirect } from "next/navigation";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { Button, EmptyState, PageHeader, Panel, rowClass, tableClass, tdClass, thClass } from "@/components/ui";
import { WebsiteError, fetchInquiries, type WebsiteInquiry } from "@/lib/website/client";
import { getConnection } from "@/lib/website/connection";
import { OnlineTabs, when } from "../parts";

const KIND: Record<string, string> = { STOCK: "Out of stock", QUOTE: "Price", UNLISTED: "Not on the website", BULK: "Bulk list", NOTIFY: "Tell me when back" };

/** What visitors ask the website for, read live. Nothing is kept here, and the website doesn't say who asked. */
export default async function AskedPage() {
  const user = await requirePage("onlineOrders");
  if (!can(user.access, "purchaseOrders")) redirect("/online-orders");
  const c = await getConnection();
  let rows: WebsiteInquiry[] = [];
  let problem = c?.enabled && c.url && c.key ? "" : "The website connection is off.";
  if (!problem) {
    try {
      rows = (await fetchInquiries(c!)).filter((q) => q.items.length);
    } catch (e) {
      if (!(e instanceof WebsiteError)) throw e;
      problem = e.message;
    }
  }
  return (
    <div>
      <PageHeader title="Asked for on the website" description="Open inquiries, newest first. Make a purchase order to get the goods from a supplier. Answer the customer on the website's dashboard." action={<OnlineTabs current="asked" access={user.access} />} />
      <Panel>
        {problem ? (
          <p role="alert" className="p-6 text-warn">{problem}</p>
        ) : rows.length === 0 ? (
          <EmptyState>No open inquiries.</EmptyState>
        ) : (
          <div className="tablewrap">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Inquiry</th>
                  <th className={thClass}>Items</th>
                  <th className={thClass} />
                </tr>
              </thead>
              <tbody>
                {rows.map((q) => (
                  <tr key={q.ref} className={rowClass}>
                    <td className={tdClass} data-label="Inquiry">
                      <span className="font-mono font-medium">{q.ref}</span>
                      <div className="text-[13px] text-ink-muted">
                        {KIND[q.kind] ?? q.kind}, {when(new Date(q.madeAt))}
                      </div>
                    </td>
                    <td className={tdClass} data-label="Items">
                      {q.items.map((i, n) => (
                        <div key={n}>
                          <span className="font-mono">{i.qty}</span> × {i.name}
                        </div>
                      ))}
                    </td>
                    <td className={`${tdClass} text-right`} data-label="Order it">
                      <Link href={`/purchase-orders/new?inquiry=${encodeURIComponent(q.ref)}`}>
                        <Button variant="secondary" size="sm">Make a purchase order</Button>
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
