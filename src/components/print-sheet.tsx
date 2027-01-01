// The sheet every printed document sits on, with the shop's letterhead
// behind it.
//
// Three things here are less obvious than they look:
//
// 1. The artwork is a real <img>, never a CSS background. Browsers drop
//    background images from printouts unless the user ticks "Background
//    graphics" in the print dialog, which shop staff will not do. An <img>
//    always prints.
//
// 2. It is `position: fixed`, which in print means it repaints on EVERY page —
//    so a bill that runs onto a second sheet still lands on letterhead.
//
// 3. With artwork, the @page margins are ZERO and the margins become padding on
//    the sheet instead. Chrome clips everything to the @page content box, so
//    artwork pulled out into the margins with negative offsets does not print
//    at all. `box-decoration-break: clone` repeats the padding on every printed
//    page, so page 2's text still clears the letterhead.
//
// The margins come from settings because every letterhead puts its logo and
// footer somewhere different, and the owner needs to nudge the text clear of
// them without waiting for a code change.

import {
  A4_HEIGHT_MM,
  A4_WIDTH_MM,
  dateFieldOf,
  drawsArtwork,
  letterheadSrc,
  type BusinessSettings,
} from "@/lib/letterhead";

export function PrintSheet({
  settings,
  documentDate,
  children,
}: {
  settings: BusinessSettings;
  /**
   * The document's own date. Printed onto the letterhead's "Date: ____" rule
   * when the artwork has one — stationery leaves that blank for someone to
   * write in, and the app knows the answer.
   */
  documentDate?: Date;
  children: React.ReactNode;
}) {
  const { marginTopMm: top, marginBottomMm: bottom, marginSideMm: side } = settings;
  const artwork = drawsArtwork(settings);
  const dateField = dateFieldOf(settings);
  const showDate = Boolean(dateField && documentDate);

  return (
    <>
      <style>{`
        @page { size: A4; margin: ${artwork ? "0" : `${top}mm ${side}mm ${bottom}mm`}; }
        @media print {
          .print-sheet-frame {
            max-width: none !important;
            width: 100% !important;
          }
          .letterhead-layer {
            display: block !important;
            position: fixed;
            inset: 0;
            width: 100%;
            height: 100%;
            max-width: none !important;
            max-height: none !important;
            object-fit: fill;
            /* 0, not -1: a negative z-index sinks it under the page's own
               backgrounds. The sheet sits above it at 1. */
            z-index: 0;
          }
          .print-sheet.has-letterhead {
            /* The sheet is forced opaque white for print in globals.css, which
               would paint straight over the artwork behind it. */
            background: transparent !important;
            z-index: 1;
            /* The on-screen min-height is a hair taller than A4 and spills a
               blank second page. */
            min-height: 0 !important;
            /* Repeat the margin padding on every printed page, so page 2's
               text also clears the letterhead's header and footer. */
            box-decoration-break: clone;
            -webkit-box-decoration-break: clone;
          }
          /* Fixed like the artwork, so it lands on the rule on every page. The
             page has no margins, so these are plain paper coordinates. */
          .letterhead-date {
            position: fixed;
            top: ${dateField ? dateField.yMm : 0}mm;
            left: ${dateField ? dateField.xMm : 0}mm;
          }
          /* iOS Safari ignores @page margins/size and locks position:fixed to the
             narrow phone screen viewport during print, squishing the letterhead
             into the left half of the sheet. Position it against the full-width
             sheet frame instead, capped at 250mm so it fits both A4 and US Letter
             without spilling onto a blank page 2. */
          @supports (-webkit-touch-callout: none) {
            .letterhead-layer {
              position: absolute !important;
              top: 0;
              left: 0;
              right: 0;
              bottom: auto;
              width: 100% !important;
              height: auto !important;
              max-width: none !important;
              max-height: 250mm !important;
              object-fit: fill;
            }
            .letterhead-date {
              position: absolute !important;
            }
          }
        }
      `}</style>

      {/* White behind the sheet on screen, so the gap between the letterhead's
          two halves on a long document reads as plain paper. */}
      <div className={`print-sheet-frame relative mx-auto max-w-[794px] ${artwork ? "bg-white print:bg-transparent" : ""}`}>
        {artwork && (
          <>
            {/* For paper only: the print rules above show it, full page, on
                every sheet. Hidden on screen (see the two halves below). */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={letterheadSrc(settings)}
              alt=""
              aria-hidden="true"
              className="letterhead-layer pointer-events-none hidden"
            />
            {/* On screen: the artwork's top half at the top of the preview and its
                bottom half at the bottom. A one-page document shows the whole
                letterhead exactly as before; a longer one (a long bill-by-bill
                report or statement) gets plain paper in between. Stretching one
                image over the whole sheet used to blow the logo up over the text,
                and a single A4 copy put its footer band across the rows. */}
            {(["top", "bottom"] as const).map((half) => (
              <div
                key={half}
                aria-hidden="true"
                className={`pointer-events-none absolute inset-x-0 overflow-hidden print:hidden ${half === "top" ? "top-0" : "bottom-0"}`}
                style={{ aspectRatio: `${A4_WIDTH_MM} / ${A4_HEIGHT_MM / 2}` }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={letterheadSrc(settings)}
                  alt=""
                  className={`absolute inset-x-0 h-auto w-full ${half === "top" ? "top-0" : "bottom-0"}`}
                />
              </div>
            ))}
          </>
        )}
        {showDate && (
          <span
            className="letterhead-date absolute z-10 whitespace-nowrap text-[10pt] leading-none text-black"
            style={{ top: `${dateField!.yMm}mm`, left: `${dateField!.xMm}mm` }}
          >
            {documentDate!.toLocaleDateString("en-PK", { year: "numeric", month: "short", day: "numeric" })}
          </span>
        )}
        <div
          className={`print-sheet relative bg-transparent p-8 text-ink ${
            artwork ? "has-letterhead" : "rounded-panel border border-line bg-surface shadow-sm"
          }`}
          style={
            // On screen, mirror the paper's proportions so what the owner sees
            // in the preview is what comes out of the printer.
            artwork
              ? { minHeight: `calc(794px * ${A4_HEIGHT_MM} / ${A4_WIDTH_MM})`, padding: `${top}mm ${side}mm ${bottom}mm` }
              : undefined
          }
        >
          {children}
        </div>
      </div>
    </>
  );
}
