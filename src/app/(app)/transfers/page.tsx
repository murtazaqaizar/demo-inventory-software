import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { Button, EmptyState, PageHeader, Panel, rowClass, tableClass, tdClass, thClass } from "@/components/ui";

// Stock transfers between locations (client C, 2026-11-30), newest first.
export default async function TransfersPage() {
  await requirePage("transfers");
  const transfers = await prisma.stockTransfer.findMany({
    orderBy: { createdAt: "desc" },
    take: 50,
    include: {
      fromLocation: { select: { name: true } },
      toLocation: { select: { name: true } },
      _count: { select: { movements: true } },
    },
  });

  return (
    <div>
      <PageHeader
        title="Stock transfers"
        description="Stock moved between your locations — e.g. warehouse to shop. Totals never change, only where the stock is."
        action={
          <Link href="/transfers/new">
            <Button>+ New transfer</Button>
          </Link>
        }
      />
      <Panel>
        {transfers.length === 0 ? (
          <EmptyState>No transfers yet.</EmptyState>
        ) : (
          <div className="tablewrap">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>#</th>
                  <th className={thClass}>Date</th>
                  <th className={thClass}>From → To</th>
                  <th className={thClass}>Lines</th>
                  <th className={thClass}>By</th>
                  <th className={thClass}>Note</th>
                </tr>
              </thead>
              <tbody>
                {transfers.map((t) => (
                  <tr key={t.id} className={rowClass}>
                    <td className={`${tdClass} font-mono`} data-label="#">
                      <Link href={`/transfers/${t.id}`} className="underline-offset-2 hover:underline">
                        #{t.number}
                      </Link>
                    </td>
                    <td className={`${tdClass} font-mono text-ink-muted`} data-label="Date">
                      {t.createdAt.toLocaleDateString("en-PK")}
                    </td>
                    <td className={tdClass} data-label="From → To">
                      {t.fromLocation.name} → {t.toLocation.name}
                    </td>
                    <td className={tdClass} data-label="Lines">
                      {t._count.movements / 2}
                    </td>
                    <td className={`${tdClass} text-ink-muted`} data-label="By">
                      {t.username}
                    </td>
                    <td className={`${tdClass} text-ink-muted`} data-label="Note">
                      {t.note ?? "—"}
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
