"use client";

// The old-bill import page (client request 2026-12-05), same steps as the
// product import:
//   1. choose a file  → read it HERE, in the browser, into plain text rows
//   2. preview        → previewBillImport (server) runs the rules, saves nothing
//   3. import         → runBillImport (server) re-checks, then writes all or nothing
//   4. done           → counts, Undo, and the rows that weren't imported
//
// The Excel libraries load only when a file is chosen or a download is clicked.

import { useRef, useState, useTransition } from "react";
import Link from "next/link";
import { Badge, Button, Panel, PanelHeader, tableClass, tdClass, thClass, rowClass } from "@/components/ui";
import { formatPKR } from "@/lib/money";
import { EXCEL_DATE_MARK } from "@/lib/product-import";
import { billFieldOf, billTemplateSheets, type BillField, type BillImportPlan, type RowStatus, type Sheet } from "@/lib/old-bill-import";
import { parseCsv, problemRowsSheet, toSheet, type OutSheet } from "@/lib/sheet-file";
import type { BillImportResult } from "@/lib/old-bill-import-db";
import { previewBillImport, runBillImport } from "./actions";
import { RecentBillImports, UndoBillImport, type RecentBillImport } from "./recent-imports";

type Stage =
  | { kind: "pick" }
  | { kind: "preview"; fileName: string; sheet: Sheet; plan: BillImportPlan }
  | { kind: "done"; fileName: string; sheet: Sheet; plan: BillImportPlan; result: BillImportResult };

class ReadError extends Error {}

const XLS = "That's an old-style .xls file. Open it in Excel, choose Save As → Excel Workbook (.xlsx), and upload that.";

async function readFile(file: File): Promise<Sheet> {
  if (/\.csv$/i.test(file.name)) return toSheet(parseCsv(await file.text()));
  if (/\.xls$/i.test(file.name)) throw new ReadError(XLS);
  const { readSheet } = await import("read-excel-file/browser");
  try {
    return toSheet(await readSheet(file, { parseNumber: (s: string) => s }));
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "XLS_FILE_NOT_SUPPORTED") throw new ReadError(XLS);
    if (code === "NO_DATA") throw new ReadError("That file is empty.");
    throw new ReadError("That file couldn't be read as a spreadsheet. Upload an Excel (.xlsx) or CSV file.");
  }
}

async function download(sheets: OutSheet[], fileName: string) {
  const { default: writeExcelFile } = await import("write-excel-file/browser");
  await writeExcelFile(sheets).toFile(fileName);
}

const STATUS: Record<RowStatus, { label: string; tone: "green" | "amber" | "red" }> = {
  new: { label: "New", tone: "green" },
  skip: { label: "Skip", tone: "amber" },
  error: { label: "Problem", tone: "red" },
};

type Filter = "all" | RowStatus;
const MAX_SHOWN = 1000;

export function BillImportClient({
  units,
  products,
  recent,
}: {
  units: { name: string; short: string; decimals: boolean }[];
  products: { code: string; label: string }[];
  recent: RecentBillImport[];
}) {
  const [stage, setStage] = useState<Stage>({ kind: "pick" });
  const [error, setError] = useState<string | null>(null);
  const [oldMoney, setOldMoney] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [reading, setReading] = useState(false);
  const [pending, startTransition] = useTransition();
  const fileInput = useRef<HTMLInputElement>(null);

  function reset() {
    setStage({ kind: "pick" });
    setError(null);
    setOldMoney(null);
    setFilter("all");
    if (fileInput.current) fileInput.current.value = "";
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    setReading(true);
    try {
      const sheet = await readFile(file);
      const res = await previewBillImport(sheet);
      if (!res.ok) return setError(res.error);
      setStage({ kind: "preview", fileName: file.name, sheet, plan: res.plan });
      setFilter(res.plan.summary.errorRows ? "error" : "all");
    } catch (e) {
      setError(e instanceof ReadError ? e.message : "Something went wrong reading that file. Try again.");
    } finally {
      setReading(false);
    }
  }

  function onImport(confirmOldMoney = false) {
    if (stage.kind !== "preview") return;
    const { sheet, fileName } = stage;
    setError(null);
    startTransition(async () => {
      const res = await runBillImport(sheet, fileName, confirmOldMoney);
      setOldMoney(res.ok ? null : (res.oldMoney ?? null));
      if (res.ok) {
        setStage({ kind: "done", fileName, sheet, plan: stage.plan, result: res.result });
      } else {
        if (!res.oldMoney) setError(res.error);
        if (res.plan) {
          setStage({ kind: "preview", fileName, sheet, plan: res.plan });
          setFilter(res.plan.summary.errorRows ? "error" : "all");
        }
      }
    });
  }

  // --- 1. Choose a file -------------------------------------------------------
  if (stage.kind === "pick") {
    return (
      <>
        <Panel pad className="max-w-3xl">
          <ol className="mb-5 list-decimal space-y-1.5 pl-5 text-[15px] text-ink">
            <li>
              Download the template and fill the <span className="font-medium">Old bills</span> sheet — one row per item;
              rows with the same old bill number make one bill. <span className="font-medium">How to fill</span> has
              examples.
            </li>
            <li>Upload it here. Every row is checked before anything is saved.</li>
            <li>Fix any problems in Excel and upload again, then press Import.</li>
          </ol>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="secondary" onClick={() => download(billTemplateSheets(units, products), "old-bills-template.xlsx")}>
              Download template
            </Button>
            <label className="group inline-flex">
              <input
                ref={fileInput}
                type="file"
                accept=".xlsx,.csv,.xls"
                className="sr-only"
                disabled={reading}
                onChange={(e) => onFile(e.target.files?.[0])}
              />
              <span
                className={
                  "inline-flex h-10 items-center justify-center rounded-control border border-transparent bg-accent px-5 " +
                  "text-[15px] font-semibold text-white transition-colors duration-[140ms] " +
                  "group-focus-within:shadow-[0_0_0_3px_var(--color-accent-soft)] " +
                  (reading ? "cursor-not-allowed opacity-45" : "cursor-pointer hover:bg-accent-hover active:bg-accent-press")
                }
              >
                {reading ? "Checking…" : "Upload .xlsx or .csv"}
              </span>
            </label>
          </div>
          <ul className="mt-4 list-disc space-y-1 pl-5 text-[13px] text-ink-muted">
            <li>Old bills never change stock.</li>
            <li>A customer not in the app yet is added for you — the preview lists them by name first.</li>
            <li>A product code that matches makes a stock line; otherwise the line is saved as free text.</li>
            <li>
              <span className="font-medium text-ink">record_only = yes</span> keeps a bill for reference only: it counts in no
              balance, cash or report. Otherwise it counts, and what was paid goes into cash or bank on the bill&apos;s date.
            </li>
            <li>An old bill number that is already entered is skipped, so the same file can be uploaded again.</li>
          </ul>
          {error && <p className="mt-4 text-sm text-bad">{error}</p>}
        </Panel>
        <RecentBillImports imports={recent} />
      </>
    );
  }

  const { sheet, plan, fileName } = stage;
  const s = plan.summary;

  // --- 4. Done ----------------------------------------------------------------
  if (stage.kind === "done") {
    const r = stage.result;
    return (
      <Panel pad className="max-w-3xl">
        <h2 className="text-lg font-semibold text-ink">
          Imported {r.bills} old bill{r.bills === 1 ? "" : "s"}
        </h2>
        <p className="mt-1 text-[15px] text-ink-muted">
          From {fileName}. {r.bills === 1 ? `Bill #${r.firstNumber}.` : `Bills #${r.firstNumber} to #${r.lastNumber}.`}
          {r.customers > 0 && ` Added ${r.customers} new customer${r.customers === 1 ? "" : "s"}.`}
        </p>
        <p className="mt-1 text-[15px] text-ink-muted">
          {formatPKR(s.totalPaisa)} counts in customer balances, {formatPKR(s.paidPaisa)} of it paid
          {s.recordOnlyBills > 0 && ` · ${s.recordOnlyBills} record only`}.
        </p>
        {s.skippedRows > 0 && (
          <p className="mt-3 text-[15px] text-ink">
            {s.skippedBills} old bill{s.skippedBills === 1 ? " was" : "s were"} skipped because {s.skippedBills === 1 ? "it was" : "they were"} already entered.
          </p>
        )}
        <div className="mt-5 flex flex-wrap gap-3">
          <Link href="/billing">
            <Button>Go to bills</Button>
          </Link>
          {s.skippedRows > 0 && (
            <Button type="button" variant="secondary" onClick={() => download([problemRowsSheet(sheet, plan.rows)], "not-imported.xlsx")}>
              Download rows not imported
            </Button>
          )}
          <Button type="button" variant="quiet" onClick={reset}>
            Import another file
          </Button>
        </div>
        <div className="mt-5 border-t border-line pt-4">
          <p className="mb-2 text-sm text-ink-muted">Uploaded the wrong file?</p>
          <UndoBillImport importId={r.importId} />
        </div>
      </Panel>
    );
  }

  // --- 2/3. Preview -----------------------------------------------------------
  const col = Object.fromEntries(sheet.headers.map((h, i) => [billFieldOf(h), i])) as Partial<Record<BillField, number>>;
  const get = (cells: string[], f: BillField) =>
    col[f] === undefined ? "" : (cells[col[f]!] ?? "").replace(EXCEL_DATE_MARK, "").trim();
  const cellsByLine = new Map(sheet.rows.map((r) => [r.line, r.cells]));
  const shown = plan.rows.filter((r) => filter === "all" || r.status === filter);
  const counts: Record<Filter, number> = {
    all: plan.rows.length,
    new: plan.rows.length - s.skippedRows - s.errorRows,
    skip: s.skippedRows,
    error: s.errorRows,
  };
  const tab = (f: Filter, label: string) => (
    <button
      key={f}
      type="button"
      onClick={() => setFilter(f)}
      className={`inline-flex h-8 items-center rounded-full border px-3.5 text-[13px] font-medium transition-colors duration-150 ${
        filter === f ? "border-accent bg-accent-soft text-ink" : "border-line bg-surface text-ink-muted hover:bg-surface-alt"
      }`}
    >
      {label} ({counts[f]})
    </button>
  );

  return (
    <div className="space-y-6">
      <Panel pad>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-[13px] text-ink-muted">{fileName}</p>
            <h2 className="mt-0.5 text-lg font-semibold text-ink">
              {plan.fileErrors.length
                ? "This file can't be imported"
                : `${s.bills} old bill${s.bills === 1 ? "" : "s"} from ${s.rows} row${s.rows === 1 ? "" : "s"}`}
            </h2>
            {!plan.fileErrors.length && (
              <>
                <p className="mt-1 text-[15px] text-ink-muted">
                  {formatPKR(s.totalPaisa)} counts in customer balances · {formatPKR(s.paidPaisa)} paid
                  {s.recordOnlyBills > 0 && ` · ${s.recordOnlyBills} record only`}
                  {s.freeTextLines > 0 && ` · ${s.freeTextLines} free-text line${s.freeTextLines === 1 ? "" : "s"}`}
                </p>
                <p className="mt-0.5 text-[15px] text-ink-muted">
                  {s.skippedBills} already entered (skipped) · {s.errorRows} row{s.errorRows === 1 ? "" : "s"} with problems
                  {s.errorRows > 0 && " — fix these in Excel and upload again"}
                </p>
              </>
            )}
          </div>
          <div className="flex flex-wrap gap-2.5">
            <Button type="button" onClick={() => onImport()} disabled={!plan.canImport || pending || oldMoney !== null}>
              {pending ? "Importing… keep this page open" : `Import ${s.bills} bill${s.bills === 1 ? "" : "s"}`}
            </Button>
            <Button type="button" variant="secondary" onClick={reset} disabled={pending}>
              Choose another file
            </Button>
          </div>
        </div>

        {plan.fileErrors.length > 0 && (
          <ul className="mt-4 list-disc space-y-1 pl-5 text-sm text-bad">
            {plan.fileErrors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        )}
        {plan.ignoredColumns.length > 0 && (
          <p className="mt-3 text-sm text-warn">
            Ignored column{plan.ignoredColumns.length === 1 ? "" : "s"}: {plan.ignoredColumns.join(", ")}. If one of these
            was meant to be imported, rename it to match the template.
          </p>
        )}
        {/* Shown by name so a misspelt customer ("Ahmad" for "Ahmed") is caught here. */}
        {plan.newCustomers.length > 0 && (
          <div className="mt-4 border-t border-line pt-4 text-[15px]">
            <p className="font-medium text-ink">
              This import will add {plan.newCustomers.length} new customer{plan.newCustomers.length === 1 ? "" : "s"} — check the
              spelling:
            </p>
            <p className="mt-1 text-ink-muted">{plan.newCustomers.join(", ")}</p>
          </div>
        )}
        {error && <p className="mt-4 text-sm text-bad">{error}</p>}
      </Panel>

      {oldMoney && (
        <Panel className="border-warn/30 bg-warn-soft p-4">
          <p className="text-[15px] font-semibold text-warn">This money may already be counted</p>
          <p className="mt-1 text-[15px] text-ink">{oldMoney}</p>
          <div className="mt-3 flex gap-2">
            <Button type="button" variant="danger" onClick={() => onImport(true)} disabled={pending}>
              It was not counted, save
            </Button>
            <Button type="button" variant="secondary" onClick={() => setOldMoney(null)} disabled={pending}>
              Go back
            </Button>
          </div>
        </Panel>
      )}

      {plan.rows.length > 0 && (
        <Panel>
          <PanelHeader
            title="Rows"
            action={
              s.skippedRows + s.errorRows > 0 ? (
                <Button type="button" variant="quiet" onClick={() => download([problemRowsSheet(sheet, plan.rows)], "rows-to-fix.xlsx")}>
                  Download problem &amp; skipped rows
                </Button>
              ) : undefined
            }
          />
          <div className="flex flex-wrap gap-2 border-b border-line px-6 py-3">
            {tab("all", "All")}
            {tab("error", "Problems")}
            {tab("skip", "Skipped")}
            {tab("new", "New")}
          </div>
          <div className="tablewrap">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Row</th>
                  <th className={thClass}>Status</th>
                  <th className={thClass}>Old bill</th>
                  <th className={thClass}>Date</th>
                  <th className={thClass}>Customer</th>
                  <th className={thClass}>Item</th>
                  <th className={thClass}>Qty</th>
                  <th className={thClass}>Rate (Rs)</th>
                  <th className={thClass}>Note</th>
                </tr>
              </thead>
              <tbody>
                {shown.slice(0, MAX_SHOWN).map((r) => {
                  const cells = cellsByLine.get(r.line) ?? [];
                  const st = STATUS[r.status];
                  return (
                    <tr key={r.line} className={rowClass}>
                      <td className={`${tdClass} font-mono text-[13px] text-ink-muted`} data-label="Row">
                        {r.line}
                      </td>
                      <td className={tdClass} data-label="Status">
                        <Badge tone={st.tone}>{st.label}</Badge>
                      </td>
                      <td className={`${tdClass} font-mono`} data-label="Old bill">
                        {get(cells, "old_bill_no")}
                      </td>
                      <td className={`${tdClass} font-mono whitespace-nowrap`} data-label="Date">
                        {get(cells, "date")}
                      </td>
                      <td className={tdClass} data-label="Customer">
                        {get(cells, "customer")}
                      </td>
                      <td className={tdClass} data-label="Item">
                        {[get(cells, "product_code"), get(cells, "item"), get(cells, "color")].filter(Boolean).join(" · ")}
                      </td>
                      <td className={`${tdClass} font-mono`} data-label="Qty">
                        {[get(cells, "qty"), get(cells, "unit")].filter(Boolean).join(" ")}
                      </td>
                      <td className={`${tdClass} font-mono`} data-label="Rate">
                        {get(cells, "rate_rs")}
                      </td>
                      <td className={`${tdClass} text-sm ${r.status === "error" ? "text-bad" : "text-ink-muted"}`} data-label="Note">
                        {r.messages.join(" ")}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {shown.length > MAX_SHOWN && (
            <p className="px-6 py-3 text-sm text-ink-muted">
              Showing the first {MAX_SHOWN} of {shown.length}. Use the filters, or download the rows to see them all.
            </p>
          )}
          {shown.length === 0 && <p className="px-6 py-4 text-sm text-ink-muted">No rows here.</p>}
        </Panel>
      )}
    </div>
  );
}
