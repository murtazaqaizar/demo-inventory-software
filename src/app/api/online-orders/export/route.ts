import { ForbiddenError, requirePermApi } from "@/lib/guards";
import { LIST_TABS, listOrders } from "@/lib/website/list";
import { csvCell } from "@/lib/csv";

const STATE = { OPEN: "Not entered", MATCH: "Entered, matching", DIFF: "Entered, different", CLOSED: "Not needed" } as const;

const rs = (paisa: number) => (paisa / 100).toFixed(2);

export async function GET(req: Request) {
  try {
    await requirePermApi("onlineOrders");
  } catch (e) {
    if (e instanceof ForbiddenError) return Response.json({ error: e.message }, { status: 403 });
    throw e;
  }
  const sp = Object.fromEntries(new URL(req.url).searchParams);
  const tab = LIST_TABS.find((t) => t.key === sp.tab) ?? LIST_TABS.at(-1)!;
  const rows = (await listOrders(sp)).filter(tab.has);
  const table: (string | number)[][] = [
    ["Order", "Placed", "Customer", "Phone", "City", "Website status", "Payment", "Order total (Rs)", "In the software", "Bills", "Billed (Rs)", "Difference (Rs)", "Conflicts", "Accepted", "Reason", "Note"],
    ...rows.map(({ order: o, bills, tally }) => [
      o.ref,
      o.placedAt.toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" }),
      o.customerName,
      o.customerPhone.replace(/^(03\d\d)(\d{7})$/, "$1-$2"), // the dash keeps Excel from dropping the first 0
      o.city,
      o.status,
      o.payment,
      rs(o.totalPaisa),
      STATE[tally.state],
      bills.filter((b) => b.status !== "VOIDED").map((b) => b.number).join(" "),
      rs(tally.billedPaisa),
      tally.state === "MATCH" || tally.state === "DIFF" ? rs(tally.billedPaisa - o.totalPaisa) : "",
      tally.conflicts.map((c) => c.text).join(" "),
      tally.accepted ? "Yes" : "",
      o.closedReason ?? (tally.accepted ? (o.acceptedReason ?? "") : ""),
      o.tallyNote,
    ]),
  ];
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" });
  return new Response("\uFEFF" + table.map((r) => r.map(csvCell).join(",")).join("\r\n"), {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="online-orders-${tab.key}-${day}.csv"`, "cache-control": "no-store" },
  });
}
