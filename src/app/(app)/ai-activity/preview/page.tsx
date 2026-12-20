import Link from "next/link";
import { requireUser } from "@/lib/guards";
import { getBusinessSettings } from "@/lib/settings";
import { verifyPreviewToken } from "@/lib/mcp/preview-card";
import { Badge, PageHeader, Panel } from "@/components/ui";

export default async function AiPreviewVerificationPage({
  searchParams,
}: {
  searchParams: Promise<{ p?: string; s?: string }>;
}) {
  await requireUser();
  const sp = await searchParams;
  const doc = sp.p && sp.s ? verifyPreviewToken(sp.p, sp.s) : null;
  const settings = await getBusinessSettings();

  if (!doc) {
    return (
      <div className="mx-auto max-w-[680px]">
        <PageHeader
          title="Verification preview unavailable"
          description="This preview link has expired (links stay valid for 2 hours) or is invalid."
        />
        <Panel>
          <div className="p-6 text-[14px] text-ink-muted">
            Ask your AI assistant to run the preview again for a fresh verification sheet, or check{" "}
            <Link href="/ai-activity" className="font-medium text-accent underline underline-offset-2">
              AI Activity Monitor
            </Link>{" "}
            if the entry was already saved.
          </div>
        </Panel>
      </div>
    );
  }

  const isPreview = doc.mode === "preview";

  return (
    <div className="mx-auto max-w-[760px]">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 no-print">
        <Link href="/ai-activity" className="text-[13px] font-medium text-accent hover:underline">
          ← AI Activity Monitor
        </Link>
        <span className="text-[12px] text-ink-faint">Read-only verification sheet</span>
      </div>

      {/* Prominent Status Banner */}
      <div
        className={`mb-4 rounded-card border px-4 py-3 text-[14px] font-medium ${
          isPreview
            ? "border-amber-300 bg-amber-50 text-amber-900"
            : "border-green-300 bg-green-50 text-green-900"
        }`}
      >
        {isPreview
          ? "PREVIEW — NOT SAVED YET. Check every line and amount below, then confirm in your AI chat to save."
          : "SAVED & CONFIRMED via AI Assistant. You can review or undo this within 24 hours in AI Activity Monitor."}
      </div>

      {/* Invoice / Voucher Styled Sheet */}
      <div className="overflow-hidden rounded-card border border-line-strong bg-surface shadow-sm">
        {/* Letterhead Header */}
        <div className="border-b border-line bg-surface-alt px-6 py-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-[20px] font-bold tracking-tight text-ink">{settings.name}</p>
              {settings.address && <p className="text-[13px] text-ink-muted">{settings.address}</p>}
              {settings.phone && <p className="text-[13px] text-ink-muted">Tel: {settings.phone}</p>}
            </div>
            <div className="text-right">
              <Badge tone={isPreview ? "amber" : "green"}>{isPreview ? "PREVIEW" : "CONFIRMED"}</Badge>
              <p className="mt-1.5 text-[18px] font-semibold text-ink">{doc.title}</p>
              {doc.date && <p className="font-mono text-[13px] text-ink-muted">{doc.date}</p>}
            </div>
          </div>
        </div>

        {/* Party & Metadata */}
        <div className="border-b border-line px-6 py-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {doc.partyName && (
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
                  {doc.partyLabel ?? "Party"}
                </p>
                <p className="text-[15px] font-semibold text-ink">{doc.partyName}</p>
              </div>
            )}
            {doc.subtitle && (
              <div className={doc.partyName ? "sm:text-right" : ""}>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-ink-faint">Detail</p>
                <p className="text-[14px] text-ink">{doc.subtitle}</p>
              </div>
            )}
          </div>
          {doc.fields.length > 0 && (
            <div className="mt-4 grid grid-cols-2 gap-3 border-t border-line pt-3 sm:grid-cols-3">
              {doc.fields.map((f) => (
                <div key={f.label}>
                  <p className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">{f.label}</p>
                  <p className="text-[13px] font-medium text-ink">{f.value}</p>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Line Items Table (for Invoices, Quotations, Purchases, POs, Returns, Transfers) */}
        {doc.lines && doc.lines.length > 0 && (
          <div className="border-b border-line">
            <table className="w-full text-left text-[13px]">
              <thead className="bg-surface-alt text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
                <tr>
                  <th className="px-6 py-2.5">Item</th>
                  <th className="px-3 py-2.5 text-right">Qty</th>
                  <th className="px-3 py-2.5 text-right">Rate</th>
                  <th className="px-6 py-2.5 text-right">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {doc.lines.map((l, idx) => (
                  <tr key={`${l.name}-${idx}`}>
                    <td className="px-6 py-2.5 font-medium text-ink">
                      {l.name}
                      {l.note && <span className="ml-1.5 text-[11px] text-ink-faint">({l.note})</span>}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-ink-muted">{l.qty ?? "—"}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-ink-muted">{l.rate ?? "—"}</td>
                    <td className="px-6 py-2.5 text-right font-mono font-medium text-ink">{l.amount ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Totals */}
        {doc.totals && doc.totals.length > 0 && (
          <div className="flex justify-end px-6 py-4">
            <div className="w-full max-w-[300px] space-y-1.5">
              {doc.totals.map((t, idx) => (
                <div
                  key={t.label}
                  className={`flex items-center justify-between text-[14px] ${
                    idx === doc.totals!.length - 1
                      ? "border-t border-line pt-2 text-[16px] font-bold text-ink"
                      : "text-ink-muted"
                  }`}
                >
                  <span>{t.label}</span>
                  <span className="font-mono">{t.value}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Warnings */}
        {doc.warnings && doc.warnings.length > 0 && (
          <div className="border-t border-amber-200 bg-amber-50 px-6 py-3">
            <p className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-amber-800">Warnings to review</p>
            <ul className="list-disc space-y-0.5 pl-4 text-[13px] text-amber-900">
              {doc.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          </div>
        )}

        {/* Footer */}
        <div className="border-t border-line bg-surface-alt px-6 py-3 text-[12px] text-ink-faint">
          Prepared via AI Assistant{doc.actorName ? ` for ${doc.actorName}` : ""} ·{" "}
          {isPreview ? "Nothing has been written to your books yet." : "Recorded in your shop books."}
        </div>
      </div>
    </div>
  );
}
