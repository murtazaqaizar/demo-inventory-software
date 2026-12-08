// Paper sizes a bill or challan can be printed on, and how many item rows go on
// each sheet.
//
// The row count is FIXED per paper size rather than measured: the shop asked for
// a set number of lines per page, like a printed bill book, with the lines
// stretched to fill the sheet so no page is left half empty. A bill with more
// lines than fit carries on onto the next sheet.

export type PaperSize = "A4" | "A5";

export const PAPER_SIZES: PaperSize[] = ["A4", "A5"];

export const PAPER: Record<PaperSize, { widthMm: number; heightMm: number; rowsPerPage: number }> = {
  A4: { widthMm: 210, heightMm: 297, rowsPerPage: 20 },
  A5: { widthMm: 148, heightMm: 210, rowsPerPage: 10 },
};

export function parsePaper(value: string | string[] | undefined): PaperSize {
  return value === "A5" ? "A5" : "A4";
}

/**
 * Split lines into sheets of `perPage`. Always at least one sheet, so a bill
 * with no lines still prints its header and totals.
 */
export function chunkRows<T>(rows: T[], perPage: number): T[][] {
  const pages: T[][] = [];
  for (let i = 0; i < rows.length; i += perPage) pages.push(rows.slice(i, i + perPage));
  return pages.length ? pages : [[]];
}
