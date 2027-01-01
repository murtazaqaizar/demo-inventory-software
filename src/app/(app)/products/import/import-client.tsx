"use client";

// The import page's moving parts (client C, 2026-11-30):
//   1. choose a file  → read it HERE, in the browser, into plain text rows
//   2. preview        → previewImport (server) runs the rules, saves nothing
//   3. import         → runImport (server) re-checks against the shop as it is now,
//                       then writes everything or nothing
//   4. done           → counts, plus the rows that weren't imported, to fix
//
// The Excel libraries are loaded with import() only when a file is chosen or a
// download is clicked, so they never weigh down any other page.

import { useRef, useState, useTransition } from "react";
import Link from "next/link";
import { Badge, Button, Panel, PanelHeader, tableClass, tdClass, thClass, rowClass } from "@/components/ui";
import { EXCEL_DATE_MARK, fieldOf, locationStockColumn, type Field, type ImportPlan, type RowStatus, type Sheet } from "@/lib/product-import";
import { parseCsv, problemRowsSheet, templateSheets, toSheet, type OutSheet, type ShopLists } from "@/lib/sheet-file";
import type { ImportResult } from "@/lib/product-import-db";
import { previewImport, runImport } from "./actions";
import { RecentImports, UndoImport, type RecentImport } from "./recent-imports";

type Stage =
  | { kind: "pick" }
  | { kind: "preview"; fileName: string; sheet: Sheet; plan: ImportPlan }
  | { kind: "done"; fileName: string; sheet: Sheet; plan: ImportPlan; result: ImportResult };

// Errors we explain in plain words rather than as a stack trace.
class ReadError extends Error {}

async function readFile(file: File): Promise<Sheet> {
  if (/\.csv$/i.test(file.name)) return toSheet(parseCsv(await file.text()));
  if (/\.xls$/i.test(file.name)) {
    throw new ReadError("That's an old-style .xls file. Open it in Excel, choose Save As → Excel Workbook (.xlsx), and upload that.");
  }
  const { readSheet } = await import("read-excel-file/browser");
  try {
    // parseNumber keeps numbers exactly as written; planImport parses them itself.
    return toSheet(await readSheet(file, { parseNumber: (s: string) => s }));
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "XLS_FILE_NOT_SUPPORTED") {
      throw new ReadError("That's an old-style .xls file. Open it in Excel, choose Save As → Excel Workbook (.xlsx), and upload that.");
    }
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
const MAX_SHOWN = 1000; // a 5,000-row table would make the page sluggish

export function ImportClient({
  lists,
  unitShort,
  recent,
}: {
  lists: ShopLists;
  /** unit id → short label ("m"), to show a new category's unit in the preview. */
  unitShort: Record<string, string>;
  /** The last imports, each with Undo. */
  recent: RecentImport[];
}) {
  const [stage, setStage] = useState<Stage>({ kind: "pick" });
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [reading, setReading] = useState(false);
  const [pending, startTransition] = useTransition();
  const fileInput = useRef<HTMLInputElement>(null);

  function reset() {
    setStage({ kind: "pick" });
    setError(null);
    setFilter("all");
    if (fileInput.current) fileInput.current.value = "";
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    setReading(true);
    try {
      const sheet = await readFile(file);
      const res = await previewImport(sheet);
      if (!res.ok) return setError(res.error);
      setStage({ kind: "preview", fileName: file.name, sheet, plan: res.plan });
      // Open on the problems when there are any — that's what needs attention.
      setFilter(res.plan.summary.errorRows ? "error" : "all");
    } catch (e) {
      setError(e instanceof ReadError ? e.message : "Something went wrong reading that file. Try again.");
    } finally {
      setReading(false);
    }
  }

  function onImport() {
    if (stage.kind !== "preview") return;
    const { sheet, fileName } = stage;
    setError(null);
    startTransition(async () => {
      const res = await runImport(sheet, fileName);
      if (res.ok) {
        setStage({ kind: "done", fileName, sheet, plan: stage.plan, result: res.result });
      } else {
        setError(res.error);
        // The shop changed since the preview: show the fresh check.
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
            Download the template and fill the <span className="font-medium">Products</span> sheet. The{" "}
            <span className="font-medium">How to fill</span> sheet has examples; <span className="font-medium">Your lists</span>{" "}
            shows the units, categories, brands and colors you already have.
          </li>
          <li>Upload it here. You&apos;ll see every row checked before anything is saved.</li>
          <li>Fix any problems in Excel and upload again, then press Import.</li>
        </ol>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="secondary" onClick={() => download(templateSheets(lists), "product-import-template.xlsx")}>
            Download template
          </Button>
          {/* A file picker can't be a <Button>, so the label wears the primary
              button's classes; the real input stays focusable for the keyboard. */}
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
        <p className="mt-4 text-[13px] text-ink-muted">
          Units are not created by an import — add any missing unit on{" "}
          <Link href="/categories" className="underline-offset-2 hover:underline">
            Categories
          </Link>{" "}
          first. Products that already exist are skipped, never changed.
        </p>
        {error && <p className="mt-4 text-sm text-bad">{error}</p>}
        </Panel>
        <RecentImports imports={recent} />
      </>
    );
  }

  const { sheet, plan, fileName } = stage;
  const s = plan.summary;

  // --- 4. Done ----------------------------------------------------------------
  if (stage.kind === "done") {
    const r = stage.result;
    // An import only runs with zero problem rows, so what's left out is the skips.
    const leftOut = s.skippedRows;
    return (
      <Panel pad className="max-w-3xl">
        <h2 className="text-lg font-semibold text-ink">Imported {r.products} products</h2>
        <p className="mt-1 text-[15px] text-ink-muted">
          From {fileName}. Codes {r.firstCode} to {r.lastCode}.
          {r.categories + r.brands + r.colors > 0 &&
            ` Also added ${[
              r.categories && `${r.categories} categor${r.categories === 1 ? "y" : "ies"}`,
              r.brands && `${r.brands} brand${r.brands === 1 ? "" : "s"}`,
              r.colors && `${r.colors} color${r.colors === 1 ? "" : "s"}`,
            ]
              .filter(Boolean)
              .join(", ")}.`}
        </p>
        {leftOut > 0 && (
          <p className="mt-3 text-[15px] text-ink">
            {leftOut} row{leftOut === 1 ? " was" : "s were"} not imported because the product already exists.
          </p>
        )}
        <div className="mt-5 flex flex-wrap gap-3">
          <Link href="/products">
            <Button>Go to products</Button>
          </Link>
          {leftOut > 0 && (
            <Button type="button" variant="secondary" onClick={() => download([problemRowsSheet(sheet, plan.rows, { retypeDates: true })], "not-imported.xlsx")}>
              Download rows not imported
            </Button>
          )}
          <Button type="button" variant="quiet" onClick={reset}>
            Import another file
          </Button>
        </div>
        {/* The likeliest moment to notice a wrong file is right after importing it. */}
        <div className="mt-5 border-t border-line pt-4">
          <p className="mb-2 text-sm text-ink-muted">Uploaded the wrong file?</p>
          <UndoImport importId={r.importId} />
        </div>
      </Panel>
    );
  }

  // --- 2/3. Preview -----------------------------------------------------------
  const col = Object.fromEntries(sheet.headers.map((h, i) => [locationStockColumn(h, lists.locations) ? null : fieldOf(h), i])) as Partial<Record<Field, number>>;
  // A date cell carries an internal marker (EXCEL_DATE_MARK) for the checker; show
  // just the date Excel made of it, the way the problem-rows download already does.
  const get = (cells: string[], f: Field) =>
    col[f] === undefined ? "" : (cells[col[f]!] ?? "").replace(EXCEL_DATE_MARK, "").trim();
  // Per-location stock columns ("Shop stock", "Warehouse stock"), recognised the
  // same way the rules recognise them.
  const locCols = sheet.headers
    .map((h, i) => ({ i, name: locationStockColumn(h, lists.locations) }))
    .filter((x): x is { i: number; name: string } => x.name !== null);
  const stockText = (cells: string[]) =>
    locCols.length
      ? locCols
          .map(({ i, name }) => ({ name, v: (cells[i] ?? "").trim() }))
          .filter((x) => x.v)
          .map((x) => `${x.name} ${x.v}`)
          .join(" · ")
      : [get(cells, "opening_stock"), get(cells, "location")].filter(Boolean).join(" · ");
  const cellsByLine = new Map(sheet.rows.map((r) => [r.line, r.cells]));
  const shown = plan.rows.filter((r) => filter === "all" || r.status === filter);
  const counts: Record<Filter, number> = { all: plan.rows.length, new: plan.rows.length - s.skippedRows - s.errorRows, skip: s.skippedRows, error: s.errorRows };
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
                : `${s.newProducts} new product${s.newProducts === 1 ? "" : "s"} from ${s.rows} row${s.rows === 1 ? "" : "s"}`}
            </h2>
            {!plan.fileErrors.length && (
              <p className="mt-1 text-[15px] text-ink-muted">
                {s.skippedRows} already exist (skipped) · {s.errorRows} with problems
                {s.errorRows > 0 && " — fix these in Excel and upload again"}
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2.5">
            <Button type="button" onClick={onImport} disabled={!plan.canImport || pending}>
              {pending ? "Importing… keep this page open" : `Import ${s.newProducts} product${s.newProducts === 1 ? "" : "s"}`}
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

        {/* What will be CREATED — shown by name so a typo ("Bosh") is caught here,
            not after it has become a brand. */}
        {s.newCategories + s.newBrands + s.newColors > 0 && (
          <div className="mt-4 space-y-1.5 border-t border-line pt-4 text-[15px]">
            <p className="font-medium text-ink">This import will also add — check the spelling:</p>
            {plan.create.categories.length > 0 && (
              <p className="text-ink-muted">
                <span className="text-ink">Categories:</span>{" "}
                {plan.create.categories.map((c) => `${c.name} (${unitShort[c.unitId] ?? "?"})`).join(", ")}
              </p>
            )}
            {plan.create.brands.length > 0 && (
              <p className="text-ink-muted">
                <span className="text-ink">Brands:</span> {plan.create.brands.join(", ")}
              </p>
            )}
            {plan.create.colors.length > 0 && (
              <p className="text-ink-muted">
                <span className="text-ink">Colors:</span> {plan.create.colors.map((c) => c.name).join(", ")}
              </p>
            )}
          </div>
        )}
        {error && <p className="mt-4 text-sm text-bad">{error}</p>}
      </Panel>

      {plan.rows.length > 0 && (
        <Panel>
          <PanelHeader
            title="Rows"
            action={
              s.skippedRows + s.errorRows > 0 ? (
                <Button type="button" variant="quiet" onClick={() => download([problemRowsSheet(sheet, plan.rows, { retypeDates: true })], "rows-to-fix.xlsx")}>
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
                  <th className={thClass}>Product</th>
                  <th className={thClass}>Color</th>
                  <th className={thClass}>Stock</th>
                  <th className={thClass}>Cost (Rs)</th>
                  <th className={thClass}>Note</th>
                </tr>
              </thead>
              <tbody>
                {shown.slice(0, MAX_SHOWN).map((r) => {
                  const cells = cellsByLine.get(r.line) ?? [];
                  const st = STATUS[r.status];
                  const product = [
                    get(cells, "category"),
                    [get(cells, "brand"), get(cells, "model")].filter(Boolean).join(" "),
                    get(cells, "size"),
                    get(cells, "variant"),
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <tr key={r.line} className={rowClass}>
                      <td className={`${tdClass} font-mono text-[13px] text-ink-muted`} data-label="Row">
                        {r.line}
                      </td>
                      <td className={tdClass} data-label="Status">
                        <Badge tone={st.tone}>{st.label}</Badge>
                      </td>
                      <td className={tdClass} data-label="Product">
                        {product || <span className="text-ink-faint">—</span>}
                      </td>
                      <td className={tdClass} data-label="Color">
                        {get(cells, "color")}
                      </td>
                      <td className={`${tdClass} font-mono`} data-label="Stock">
                        {stockText(cells)}
                      </td>
                      <td className={`${tdClass} font-mono`} data-label="Cost">
                        {get(cells, "cost_rs")}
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
