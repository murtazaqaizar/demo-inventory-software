import Link from "next/link";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/guards";
import { can, type Permission } from "@/lib/permissions";
import { getBusinessSettings } from "@/lib/settings";
import { contactLine, dateFieldOf, drawsTextHeader } from "@/lib/letterhead";
import { PAPER, chunkRows, parsePaper } from "@/lib/paper";
import { ItemGrid, PagedSheet } from "@/components/paged-sheet";
import { PaperSelect } from "@/components/paper-select";
import { PrintButton } from "@/components/print-button";
import { verifyPreviewToken } from "@/lib/mcp/preview-card";
import { PageHeader, Panel } from "@/components/ui";

export default async function AiPreviewVerificationPage({
  searchParams,
}: {
  searchParams: Promise<{ p?: string; s?: string; paper?: string }>;
}) {
  const user = await requireUser();
  const sp = await searchParams;
  const doc = sp.p && sp.s ? verifyPreviewToken(sp.p, sp.s) : null;
  if (doc && user.role !== "OWNER") {
    const kindPerm: Partial<Record<typeof doc.kind, Permission>> = {
      INVOICE: "billing",
      QUOTATION: "quotations",
      PURCHASE: "purchases",
      PURCHASE_ORDER: "purchaseOrders",
      RETURN: "returns",
      TRANSFER: "transfers",
      EXPENSE: "expenses",
      CUSTOMER_PAYMENT: "customers",
      SUPPLIER_PAYMENT: "suppliers",
      CHEQUE: "cheques",
      CUSTOMER: "customers",
      SUPPLIER: "suppliers",
      PRODUCT: "products",
    };
    const needed = kindPerm[doc.kind];
    if (needed && !can(user.access, needed)) redirect("/");
    if (doc.kind === "PURCHASE" && !can(user.access, "costs")) redirect("/");
  }
  const settings = await getBusinessSettings();
  const paper = parsePaper(sp.paper);
  const { rowsPerPage } = PAPER[paper];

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
  const parsedDate = doc.date ? new Date(doc.date) : new Date();
  const docDate = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
  const items = doc.lines ?? [];
  const hasLines = items.length > 0;
  const pages = hasLines
    ? chunkRows(
        items.map((it, i) => ({ it, n: i + 1 })),
        rowsPerPage
      )
    : [[]];

  return (
    <div>
      {/* Screen-only toolbar */}
      <div className="no-print mb-4 flex flex-wrap items-center justify-between gap-2">
        <Link href="/ai-activity" className="text-sm text-ink-muted underline hover:text-ink">
          ← Back to AI Activity
        </Link>
        <div className="flex items-center gap-2">
          <PaperSelect value={paper} explicit={sp.paper !== undefined} />
          <PrintButton label="Print / Save as PDF" />
        </div>
      </div>

      {/* Prominent Status Banner (never printed onto the actual letterhead sheet) */}
      <div
        className={`no-print mx-auto mb-4 max-w-[794px] rounded-card border px-4 py-3 text-[14px] font-medium ${
          isPreview
            ? "border-amber-300 bg-amber-50 text-amber-900"
            : "border-green-300 bg-green-50 text-green-900"
        }`}
      >
        {isPreview
          ? "PREVIEW — NOT SAVED YET. This is rendered on your real shop template and letterhead. Confirm in your AI chat to save."
          : "SAVED & CONFIRMED via AI Assistant. Review or undo within 24 hours in AI Activity Monitor."}
      </div>

      {/* Real PagedSheet — renders the uploaded letterhead artwork & margins identically to /billing/[id]/print */}
      <PagedSheet
        settings={settings}
        paper={paper}
        documentDate={docDate}
        pages={pages.map((lines, i) => {
          const first = i === 0;
          const last = i === pages.length - 1;
          return (
            <>
              {/* Header — matches /billing/[id]/print exactly (hides duplicate name when letterhead artwork is uploaded) */}
              <div className="flex items-start justify-between border-b border-black pb-2">
                {drawsTextHeader(settings) ? (
                  <div>
                    <h1 className="text-xl font-bold">{settings.name}</h1>
                    <p className="text-xs text-ink-muted">{settings.tagline}</p>
                    <p className="mt-1 text-xs text-ink-muted">{contactLine(settings)}</p>
                  </div>
                ) : (
                  <div />
                )}
                <div className="text-right">
                  <p className="text-lg font-semibold leading-tight">{doc.title.toUpperCase()}</p>
                  <p className={`text-xs font-semibold tracking-wide ${isPreview ? "text-amber-700" : "text-green-700"}`}>
                    {isPreview ? "PREVIEW — NOT SAVED" : "CONFIRMED"}
                  </p>
                  {!dateFieldOf(settings) && (
                    <p className="text-xs text-ink-muted">
                      {docDate.toLocaleDateString("en-PK", { year: "numeric", month: "short", day: "numeric" })}
                    </p>
                  )}
                  {pages.length > 1 && (
                    <p className="text-xs text-ink-muted">
                      Page {i + 1} of {pages.length}
                    </p>
                  )}
                </div>
              </div>

              {first && (
                <div className="mt-2 flex flex-wrap justify-between gap-4">
                  <div>
                    {doc.partyName && (
                      <>
                        <p className="text-ink-muted">{doc.partyLabel ?? "Bill to"}</p>
                        <p className="font-medium">{doc.partyName}</p>
                      </>
                    )}
                    {doc.subtitle && <p className="mt-0.5 text-xs text-ink-muted">{doc.subtitle}</p>}
                  </div>
                  {doc.fields.length > 0 && (
                    <div className="text-right text-xs">
                      {doc.fields.map((f) => (
                        <p key={f.label}>
                          <span className="text-ink-muted">{f.label}:</span>{" "}
                          <span className="font-medium">{f.value}</span>
                        </p>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {hasLines && (
                <ItemGrid
                  columns="1.5rem minmax(0,1fr) auto auto auto"
                  header={["#", "Item", "Qty", "Rate", "Amount"]}
                  rowCount={rowsPerPage}
                  rows={lines.map(({ it, n }) => [
                    n,
                    <>
                      <span className="font-medium">{it.name}</span>
                      {it.note && <span className="ml-1 text-xs text-ink-muted">({it.note})</span>}
                    </>,
                    it.qty ?? "—",
                    it.rate ?? "—",
                    it.amount ?? "—",
                  ])}
                />
              )}

              {last && (
                <div className="mt-auto pt-4">
                  {doc.totals && doc.totals.length > 0 && (
                    <div className="flex justify-end">
                      <div className="w-64 shrink-0 space-y-0.5">
                        {doc.totals.map((t, idx) => (
                          <div
                            key={t.label}
                            className={`flex justify-between ${
                              idx === doc.totals!.length - 1
                                ? "border-t border-black pt-1 font-semibold"
                                : "text-ink-muted"
                            }`}
                          >
                            <span>{t.label}</span>
                            <span>{t.value}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {doc.warnings && doc.warnings.length > 0 && (
                    <div className="mt-3 border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                      <p className="font-semibold">Warnings to review:</p>
                      <ul className="list-disc pl-4">
                        {doc.warnings.map((w) => (
                          <li key={w}>{w}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="mt-3 border-t border-line pt-2 text-xs text-ink-muted">
                    Prepared via AI Assistant{doc.actorName ? ` for ${doc.actorName}` : ""} ·{" "}
                    {isPreview ? "Preview only — nothing has been saved yet." : "Saved in shop books."}
                  </div>
                </div>
              )}
            </>
          );
        })}
      />
    </div>
  );
}
