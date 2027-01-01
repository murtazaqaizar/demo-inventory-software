// One cell of a download that Excel will open.
//
// Names, notes and addresses can be typed by customers on the public website. Excel runs a
// cell that starts with one of these signs as a formula, so such a cell gets a quote mark
// first. Plain numbers, like -250.00 or +923001234567, are left alone.
export function csvCell(v: string | number | null | undefined): string {
  const t = String(v ?? "");
  const s = typeof v === "string" && /^[=+\-@\t\r]/.test(t) && !/^[+-]?\d+(\.\d+)?$/.test(t) && t !== "-" ? `'${t}` : t;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
