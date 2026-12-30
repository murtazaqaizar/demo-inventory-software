import { prisma } from "@/lib/prisma";
import { requireOwnerPage } from "@/lib/guards";
import { listLocations } from "@/lib/products";
import { Badge, Panel, PanelHeader, PageHeader } from "@/components/ui";
import { getConnection } from "@/lib/website/sync";
import { RefreshButton } from "../order-forms";
import { OnlineTabs, dayOf, when } from "../parts";
import { ConnectionForm } from "./connection-form";

export default async function ConnectionPage() {
  const user = await requireOwnerPage();
  const [c, locations, errors, orders] = await Promise.all([
    getConnection(),
    listLocations(),
    prisma.websiteSyncError.findMany({ orderBy: { at: "desc" }, take: 20 }),
    prisma.websiteOrder.count(),
  ]);
  return (
    <div>
      <PageHeader
        title="Website connection"
        description="The software reads orders from the website. Costs, ledgers, balances and customers never leave it. Stock counts go to the website only if you switch that on. If one of them is down, the other keeps working."
        action={<OnlineTabs current="connection" access={user.access} />}
      />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <Panel pad>
          <ConnectionForm
            initial={{
              url: c?.url ?? "",
              keyHint: c?.key ? c.key.slice(-4) : null,
              startDate: c?.startDate ? dayOf(c.startDate) : c ? "" : dayOf(new Date()),
              stockLocationId: c?.stockLocationId ?? "",
              enabled: c?.enabled ?? false,
              sendStock: c?.sendStock ?? false,
              keepForCounter: String(c?.keepForCounter ?? 0),
            }}
            locations={locations.map((l) => ({ id: l.id, name: l.name }))}
          />
        </Panel>
        <div className="flex flex-col gap-6">
          <Panel>
            <PanelHeader title="Status" action={<Badge tone={!c?.enabled ? "neutral" : c.lastError ? "red" : c.lastOkAt ? "green" : "amber"}>{!c?.enabled ? "Off" : c.lastError ? "Not working" : c.lastOkAt ? "Working" : "Not tried yet"}</Badge>} />
            <div className="flex flex-col gap-3 p-6 text-[15px]">
              {c?.enabled && c.lastError && <p className="text-bad">{c.lastError}</p>}
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
                <dt className="text-ink-muted">Last worked</dt>
                <dd>{c?.lastOkAt ? when(c.lastOkAt) : "Never"}</dd>
                <dt className="text-ink-muted">Last tried</dt>
                <dd>{c?.lastTryAt ? when(c.lastTryAt) : "Never"}</dd>
                <dt className="text-ink-muted">Orders here</dt>
                <dd className="font-mono">{orders}</dd>
                {c?.sendStock && (
                  <>
                    <dt className="text-ink-muted">Stock sent</dt>
                    <dd>
                      {c.stockSentAt ? when(c.stockSentAt) : "Not yet"}
                      {c.stockResult && <div className="text-[13px] text-ink-muted">{c.stockResult}</div>}
                    </dd>
                  </>
                )}
              </dl>
              {c?.enabled && <RefreshButton label={c.lastError ? "Try again" : "Read now"} />}
              <p className="text-[13px] text-ink-muted">It reads about once a minute while someone has the software open, and catches up on anything it missed.</p>
            </div>
          </Panel>
          {errors.length > 0 && (
            <Panel>
              <PanelHeader title="Past problems" />
              <ul className="flex flex-col gap-2.5 p-6 text-[15px]">
                {errors.map((e) => (
                  <li key={e.id}>
                    {e.message}
                    <div className="text-[13px] text-ink-muted">{when(e.at)}</div>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
