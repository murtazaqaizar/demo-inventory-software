import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requireOwnerPage } from "@/lib/guards";
import { dateInputValue, dayEnd, dayStart } from "@/lib/dates";
import {
  Badge,
  EmptyState,
  PageHeader,
  Panel,
  rowClass,
  tableClass,
  tdClass,
  thClass,
} from "@/components/ui";
import {
  inferEntityFromResponse,
  isUndoableEntityType,
  isWithinUndoWindow,
  resolveEntityLink,
  toolLabel,
} from "@/lib/mcp/undo";
import { UndoActionButton, UndoDayButton } from "./undo-controls";

function summarizeResponse(responseJson: string | null): { headline: string; amount: string | null } {
  if (!responseJson) return { headline: "Processing or no summary saved", amount: null };
  try {
    const r = JSON.parse(responseJson) as Record<string, unknown>;
    const summary = (r.summary ?? {}) as Record<string, unknown>;
    const bits: string[] = [];

    if (typeof r.number === "number") bits.push(`#${r.number}`);
    else if (typeof r.number === "string") bits.push(r.number);
    else if (typeof summary.number === "string") bits.push(`#${summary.number}`);

    if (typeof summary.purchaseOrder === "string") bits.push(`from ${summary.purchaseOrder}`);
    const cust = summary.customer as { name?: string } | undefined;
    const sup = summary.supplier as { name?: string } | undefined;
    if (cust?.name) bits.push(cust.name);
    else if (sup?.name) bits.push(sup.name);
    else if (typeof summary.vendorName === "string") bits.push(summary.vendorName);
    else if (typeof summary.name === "string") bits.push(summary.name);
    else if (typeof summary.label === "string") bits.push(summary.label);
    else if (typeof summary.category === "string") bits.push(summary.category);

    const fromLoc = summary.fromLocation as { name?: string } | undefined;
    const toLoc = summary.toLocation as { name?: string } | undefined;
    if (fromLoc?.name && toLoc?.name) bits.push(`${fromLoc.name} → ${toLoc.name}`);

    const moneyObj =
      (summary.total as { formatted?: string } | undefined) ??
      (summary.amount as { formatted?: string } | undefined) ??
      (summary.totalCost as { formatted?: string } | undefined) ??
      (summary.totalValue as { formatted?: string } | undefined);

    return {
      headline: bits.length > 0 ? bits.join(" · ") : "Completed",
      amount: moneyObj?.formatted ?? null,
    };
  } catch {
    return { headline: "Completed", amount: null };
  }
}

export default async function AiActivityPage({
  searchParams,
}: {
  searchParams: Promise<{ day?: string; status?: string; q?: string }>;
}) {
  await requireOwnerPage();
  const sp = await searchParams;
  const today = dateInputValue(new Date());
  const selectedDay = sp.day && /^\d{4}-\d{2}-\d{2}$/.test(sp.day) ? sp.day : today;
  const statusFilter = sp.status === "active" || sp.status === "undone" ? sp.status : "all";
  const q = (sp.q ?? "").trim().toLowerCase();

  const from = dayStart(selectedDay);
  const to = dayEnd(selectedDay);

  const [dayRows, totalCount, activeSessions, undoneTotal] = await Promise.all([
    prisma.mcpIdempotency.findMany({
      where: { createdAt: { gte: from, lte: to } },
      include: { user: { select: { username: true, name: true, role: true } } },
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
    prisma.mcpIdempotency.count({ where: { status: "COMPLETED" } }),
    prisma.oAuthToken.count({
      where: { revokedAt: null, refreshExpiresAt: { gt: new Date() } },
    }),
    prisma.mcpIdempotency.count({ where: { undoneAt: { not: null } } }),
  ]);

  const enriched = dayRows.map((row) => {
    const inferred = inferEntityFromResponse(row.toolName, row.responseJson);
    const entityType = row.entityType ?? inferred.entityType;
    const entityId = row.entityId ?? inferred.entityId;
    const link = resolveEntityLink(entityType, entityId);
    const info = summarizeResponse(row.responseJson);
    const canUndo =
      row.status === "COMPLETED" &&
      !row.undoneAt &&
      Boolean(entityType && entityId) &&
      isUndoableEntityType(entityType) &&
      isWithinUndoWindow(row.createdAt);
    return {
      ...row,
      entityType,
      entityId,
      link,
      label: toolLabel(row.toolName),
      headline: info.headline,
      amount: info.amount,
      canUndo,
    };
  });

  const undoableCount = enriched.filter((r) => r.canUndo).length;
  const undoneDayCount = enriched.filter((r) => Boolean(r.undoneAt)).length;

  const filtered = enriched.filter((r) => {
    if (statusFilter === "active" && r.undoneAt) return false;
    if (statusFilter === "undone" && !r.undoneAt) return false;
    if (q) {
      const hay = `${r.label} ${r.toolName} ${r.headline} ${r.user.username} ${r.amount ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return (
    <div>
      <PageHeader
        title="AI Activity Monitor"
        description="Track everything your connected AI assistants (Claude, ChatGPT, Gemini) created, inspect the saved bills/vouchers, and undo any single change or the whole day within 24 hours."
        action={<UndoDayButton day={selectedDay} count={undoableCount} />}
      />

      {/* ── KPI Summary Cards ───────────────────────────────────────────── */}
      <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-4">
        <div className="rounded-card border border-line bg-surface p-4">
          <p className="text-[12px] font-medium uppercase tracking-wide text-ink-faint">Actions on {selectedDay}</p>
          <p className="mt-1 text-[24px] font-semibold text-ink">{enriched.length}</p>
        </div>
        <div className="rounded-card border border-line bg-surface p-4">
          <p className="text-[12px] font-medium uppercase tracking-wide text-ink-faint">Undoable (24h)</p>
          <p className="mt-1 text-[24px] font-semibold text-amber-700">{undoableCount}</p>
        </div>
        <div className="rounded-card border border-line bg-surface p-4">
          <p className="text-[12px] font-medium uppercase tracking-wide text-ink-faint">Undone ({selectedDay} / All)</p>
          <p className="mt-1 text-[24px] font-semibold text-ink">
            {undoneDayCount} <span className="text-[14px] font-normal text-ink-faint">/ {undoneTotal}</span>
          </p>
        </div>
        <div className="rounded-card border border-line bg-surface p-4">
          <p className="text-[12px] font-medium uppercase tracking-wide text-ink-faint">Active AI Sessions</p>
          <p className="mt-1 text-[24px] font-semibold text-green-700">
            {activeSessions}{" "}
            <span className="text-[13px] font-normal text-ink-faint">({totalCount} total writes)</span>
          </p>
        </div>
      </div>

      <Panel>
        {/* ── Filter Bar ──────────────────────────────────────────────────── */}
        <form
          action="/ai-activity"
          className="flex flex-wrap items-end gap-3 border-b border-line px-6 py-4"
        >
          <div>
            <label className="mb-1 block text-[12px] font-medium text-ink-muted">Day</label>
            <input
              type="date"
              name="day"
              defaultValue={selectedDay}
              className="h-[36px] rounded-control border border-line-strong bg-surface px-3 text-[14px] text-ink"
            />
          </div>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-ink-muted">Status</label>
            <select
              name="status"
              defaultValue={statusFilter}
              className="h-[36px] rounded-control border border-line-strong bg-surface px-3 text-[14px] text-ink"
            >
              <option value="all">All</option>
              <option value="active">Active only</option>
              <option value="undone">Undone only</option>
            </select>
          </div>
          <div className="min-w-[200px] flex-1">
            <label className="mb-1 block text-[12px] font-medium text-ink-muted">Search</label>
            <input
              type="text"
              name="q"
              defaultValue={sp.q ?? ""}
              placeholder="Party, bill #, tool, user…"
              className="h-[36px] w-full rounded-control border border-line-strong bg-surface px-3 text-[14px] text-ink"
            />
          </div>
          <button
            type="submit"
            className="h-[36px] rounded-control bg-accent px-4 text-[14px] font-medium text-white hover:opacity-90"
          >
            Filter
          </button>
          <Link
            href="/users"
            className="h-[36px] inline-flex items-center rounded-control border border-line-strong bg-surface px-3.5 text-[14px] font-medium text-ink hover:bg-surface-alt"
          >
            Manage AI Access
          </Link>
        </form>

        {filtered.length === 0 ? (
          <EmptyState>No AI write actions recorded on {selectedDay}.</EmptyState>
        ) : (
          <div className="tablewrap">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Time</th>
                  <th className={thClass}>User</th>
                  <th className={thClass}>Action</th>
                  <th className={thClass}>Summary</th>
                  <th className={`${thClass} text-right`}>Amount</th>
                  <th className={thClass}>Status</th>
                  <th className={`${thClass} text-right`}>Proof / Undo</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((r) => (
                  <tr key={r.id} className={`${rowClass} ${r.undoneAt ? "opacity-65" : ""}`}>
                    <td className={`${tdClass} whitespace-nowrap font-mono text-[13px] text-ink-muted`} data-label="Time">
                      {r.createdAt.toLocaleTimeString("en-PK", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Karachi" })}
                    </td>
                    <td className={`${tdClass} text-ink`} data-label="User">
                      <span className="font-medium">{r.user.name}</span>{" "}
                      <span className="font-mono text-[12px] text-ink-faint">({r.user.username})</span>
                    </td>
                    <td className={tdClass} data-label="Action">
                      <Badge tone="neutral">{r.label}</Badge>
                    </td>
                    <td className={`${tdClass} text-ink`} data-label="Summary">
                      <p className={r.undoneAt ? "line-through text-ink-muted" : ""}>{r.headline}</p>
                      {r.undoNote && (
                        <p className="mt-0.5 text-[12px] text-ink-faint">
                          Undone by {r.undoneBy}: {r.undoNote}
                        </p>
                      )}
                    </td>
                    <td className={`${tdClass} whitespace-nowrap text-right font-mono text-ink`} data-label="Amount">
                      {r.amount ?? "—"}
                    </td>
                    <td className={tdClass} data-label="Status">
                      {r.undoneAt ? (
                        <Badge tone="red">Undone</Badge>
                      ) : r.status === "COMPLETED" ? (
                        <Badge tone="green">Active</Badge>
                      ) : (
                        <Badge tone="amber">{r.status}</Badge>
                      )}
                    </td>
                    <td className={`${tdClass} text-right`} data-label="Proof / Undo">
                      <div className="flex flex-wrap items-start justify-end gap-2">
                        {r.link && !r.undoneAt && (
                          <Link
                            href={r.link}
                            className="inline-flex h-[30px] items-center rounded-control border border-line-strong bg-surface px-2.5 text-[12px] font-medium text-ink hover:bg-surface-alt"
                          >
                            View
                          </Link>
                        )}
                        {r.canUndo ? (
                          <UndoActionButton actionId={r.id} label={`${r.label}: ${r.headline}`} />
                        ) : !r.undoneAt && r.status === "COMPLETED" ? (
                          <span className="pt-1 text-[11px] text-ink-faint">
                            {!isWithinUndoWindow(r.createdAt)
                              ? "24h passed"
                              : r.entityType && !isUndoableEntityType(r.entityType)
                                ? "Can't be undone here"
                                : "Legacy entry"}
                          </span>
                        ) : null}
                      </div>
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
