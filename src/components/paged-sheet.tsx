// A document printed as a stack of real sheets — A4 or A5 — each one carrying
// the shop's letterhead, instead of one long sheet the browser cuts wherever it
// likes.
//
// Why explicit pages rather than PrintSheet's single flowing sheet: the shop
// wants a fixed number of item lines per page, the lines stretched to fill the
// paper, and the bill to carry on onto a fresh sheet after that. That needs the
// app to decide where the pages break, so it builds each one itself.
//
// Each page is a box the exact size of the paper, with `@page { margin: 0 }`, so
// screen and paper are the same thing: the letterhead is an absolutely placed
// <img> inside the box (an <img>, never a CSS background — browsers drop
// backgrounds from printouts unless "Background graphics" is ticked) and the
// text sits inside the saved margins. The margins are saved for A4; on A5 they
// shrink in proportion, because the A5 letterhead is the same artwork scaled
// down.

import {
  A4_HEIGHT_MM,
  A4_WIDTH_MM,
  dateFieldOf,
  drawsArtwork,
  letterheadSrc,
  type BusinessSettings,
} from "@/lib/letterhead";
import { PAPER, type PaperSize } from "@/lib/paper";

export function PagedSheet({
  settings,
  paper,
  documentDate,
  pages,
}: {
  settings: BusinessSettings;
  paper: PaperSize;
  /** Printed onto the letterhead's "Date: ____" rule when the artwork has one. */
  documentDate?: Date;
  /** One node per sheet. Each fills the space inside the margins. */
  pages: React.ReactNode[];
}) {
  const { widthMm: w, heightMm: h } = PAPER[paper];
  const k = w / A4_WIDTH_MM;
  const pct = (mm: number, of: number) => `${(mm / of) * 100}%`;
  const artwork = drawsArtwork(settings);
  const dateField = dateFieldOf(settings);
  const showDate = Boolean(dateField && documentDate);

  return (
    <>
      <style>{`
        @page { size: ${paper}; margin: 0; }
        @media print {
          .paper-stack {
            display: block !important;
            gap: 0 !important;
          }
          .paper-page {
            box-shadow: none !important;
            break-after: page;
            break-inside: avoid;
          }
          .paper-page:last-child { break-after: auto; }
          .paper-page-bg {
            max-width: none !important;
            max-height: none !important;
            object-fit: fill;
          }
          /* iOS Safari ignores @page size/margin and adds its own ~13mm margins,
             so a fixed 210x297mm box overflows onto a blank extra page and a
             fixed 148x210mm A5 box floats small on A4. Fit each sheet to the
             printable width and cap height at 250mm (fits both A4 and Letter). */
          @supports (-webkit-touch-callout: none) {
            .paper-page {
              width: 100% !important;
              height: auto !important;
              aspect-ratio: ${w} / ${h};
              max-height: 250mm !important;
            }
          }
        }
      `}</style>

      <div className="paper-stack flex flex-col items-center gap-6">
        {pages.map((content, i) => (
          <div
            key={i}
            className="paper-page print-sheet relative overflow-hidden bg-white text-black shadow-sm"
            style={{ width: `${w}mm`, height: `${h}mm` }}
          >
            {artwork && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={letterheadSrc(settings)}
                alt=""
                aria-hidden="true"
                className="paper-page-bg pointer-events-none absolute inset-0 h-full w-full"
              />
            )}
            {showDate && (
              <span
                className="absolute z-10 whitespace-nowrap leading-none"
                style={{
                  top: pct(dateField!.yMm, A4_HEIGHT_MM),
                  left: pct(dateField!.xMm, A4_WIDTH_MM),
                  fontSize: `${10 * k}pt`,
                }}
              >
                {documentDate!.toLocaleDateString("en-PK", { year: "numeric", month: "short", day: "numeric" })}
              </span>
            )}
            <div
              className={`absolute flex flex-col ${paper === "A5" ? "text-[11px]" : "text-sm"}`}
              style={{
                top: pct(settings.marginTopMm, A4_HEIGHT_MM),
                bottom: pct(settings.marginBottomMm, A4_HEIGHT_MM),
                left: pct(settings.marginSideMm, A4_WIDTH_MM),
                right: pct(settings.marginSideMm, A4_WIDTH_MM),
              }}
            >
              {content}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

/**
 * The item lines of one sheet as a grid that fills whatever height is left on
 * the page. There are always exactly `rows` lines — a short last page is padded
 * with blank ruled lines, like a bill book — and every line gets an equal share
 * of the height, so the page is covered top to bottom.
 */
export function ItemGrid({
  columns,
  header,
  rows,
  rowCount,
  leftColumns = 2,
}: {
  /** CSS grid-template-columns, one track per column. */
  columns: string;
  header: React.ReactNode[];
  /** Cells of each real line, one node per column. */
  rows: React.ReactNode[][];
  rowCount: number;
  /** How many leading columns are text (left-aligned); the rest are figures. */
  leftColumns?: number;
}) {
  const blanks = Math.max(0, rowCount - rows.length);
  const cols = header.length;
  const cell = "flex items-center border-b border-black/30 px-1 min-w-0";

  return (
    <div
      className="mt-3 grid min-h-0 flex-1"
      style={{ gridTemplateColumns: columns, gridTemplateRows: `auto repeat(${rowCount}, minmax(0, 1fr))` }}
    >
      {header.map((h, c) => (
        <div key={`h${c}`} className={`${cell} border-b-2 border-black py-1.5 font-semibold ${c >= leftColumns ? "justify-end" : ""}`}>
          {h}
        </div>
      ))}
      {rows.map((r, i) =>
        r.map((v, c) => (
          <div key={`${i}-${c}`} className={`${cell} ${c >= leftColumns ? "justify-end whitespace-nowrap font-mono" : ""}`}>
            <div className="line-clamp-2 leading-tight">{v}</div>
          </div>
        )),
      )}
      {Array.from({ length: blanks * cols }, (_, j) => (
        <div key={`b${j}`} className={cell} />
      ))}
    </div>
  );
}
