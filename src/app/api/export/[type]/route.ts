import { prisma } from "@/lib/prisma";
import { fromMilli, lineAmount, unitOf, unitShort } from "@/lib/qty";
import { requireOwnerApi, requirePermApi, ForbiddenError } from "@/lib/guards";
import { docTotal, getAging, getCustomerLedgers, getLaterPaidByInvoice, sumPaid, PAYMENTS_WITH_CHEQUE } from "@/lib/receivables";
import { getColorStockMap, getLocationStockMap, getStockMap } from "@/lib/stock";
import { locStockKey } from "@/lib/locations";
import { COLOR_FIELDS, PRODUCT_BRAND, listLocations } from "@/lib/products";
import { colorsOf, stockKey } from "@/lib/variants";
import { getIncomeStatement, resolvePeriod } from "@/lib/reports";
import { getBalanceSheet } from "@/lib/balance-sheet";
import { dateInputValue, todayInputValue } from "@/lib/dates";
import { csvCell } from "@/lib/csv";

const rs = (paisa: number) => (paisa / 100).toFixed(2);

function csv(rows: (string | number)[][]): string {
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
}

// Owner-only CSV exports (improvement 9) — for the accountant, tax time, or a
// human-readable backup. Amounts are exported in RUPEES.
export async function GET(
  req: Request,
  ctx: { params: Promise<{ type: string }> }
) {
  const { type } = await ctx.params;
  try {
    // The balance sheet shows every bank balance, so it is the owner's alone.
    await (type === "balance-sheet" ? requireOwnerApi() : requirePermApi("reports"));
  } catch (e) {
    if (e instanceof ForbiddenError) return Response.json({ error: e.message }, { status: 403 });
    throw e;
  }

  const url = new URL(req.url);
  let rows: (string | number)[][] = [];
  let name = type;

  switch (type) {
    case "stock-valuation": {
      // Hidden products too, when they still hold stock: it is still owned, and the
      // balance sheet counts it.
      const everyProduct = await prisma.product.findMany({
        include: { category: { select: { name: true, unit: true } }, ...PRODUCT_BRAND, colors: { select: { color: { select: COLOR_FIELDS } } } },
        orderBy: { code: "asc" },
      });
      const ids = everyProduct.map((p) => p.id);
      // Several locations (client C): a quantity column per location, and a value
      // line per location under the total. One location = the sheet as before.
      const locations = await listLocations();
      const multi = locations.length > 1;
      const [stock, colorStock, locStock] = await Promise.all([
        getStockMap(ids),
        getColorStockMap(ids),
        multi ? getLocationStockMap(ids) : Promise.resolve(new Map<string, number>()),
      ]);
      // Stock by product, then by color id ("" = no color), only where there is some.
      const byColor = new Map<string, Map<string, number>>();
      for (const [key, qty] of colorStock) {
        if (qty === 0) continue;
        const [productId, colorId] = key.split("|");
        byColor.set(productId, (byColor.get(productId) ?? new Map()).set(colorId, qty));
      }
      const products = everyProduct.filter((p) => p.active || byColor.has(p.id));
      // Separate columns (not productLabel) so the owner can sort/filter in Excel.
      const header = [
        "Code", "Product", "Category", "Brand", "Model", "Color", "Size", "Variant", "Specification",
        "In stock",
        ...(multi ? locations.map((l) => `Qty in ${l.name}`) : []),
        "Unit", "Cost/unit (Rs)", "Stock value (Rs)",
      ];
      rows = [header];
      let totalValue = 0;
      const valueAt = new Map<string, number>(); // location id → paisa
      for (const p of products) {
        // A product with color variants gets one row per color (client B: "how much
        // pipe do I have in each color"); the rest get a single row.
        const colors = colorsOf(p);
        const parts = colors.length
          ? colors.map((c) => ({ color: c.name, colorId: c.id as string | null, qty: colorStock.get(stockKey(p.id, c.id)) ?? 0 }))
          : [{ color: "", colorId: null as string | null, qty: colorStock.get(stockKey(p.id, null)) ?? 0 }];
        // Stock the rows above miss: counted before the product had colors, or in a color
        // it no longer has.
        for (const [id, qty] of byColor.get(p.id) ?? []) {
          if (parts.some((x) => (x.colorId ?? "") === id)) continue;
          parts.push({ color: id ? "(removed color)" : "(no color)", colorId: id || null, qty });
        }
        // Valued whole, as the balance sheet does, so the two totals are the same to the paisa.
        totalValue += lineAmount(stock.get(p.id) ?? 0, p.latestCostPaisa);
        for (const part of parts) {
          const value = lineAmount(part.qty, p.latestCostPaisa);
          const perLoc = locations.map((l) => locStock.get(locStockKey(p.id, part.colorId, l.id)) ?? 0);
          if (multi) {
            locations.forEach((l, i) => valueAt.set(l.id, (valueAt.get(l.id) ?? 0) + lineAmount(perLoc[i], p.latestCostPaisa)));
          }
          rows.push([
            p.code,
            p.active ? p.name : `${p.name} (hidden)`,
            p.category?.name ?? "",
            p.brand?.name ?? "",
            p.model ?? "",
            part.color,
            p.size ?? "",
            p.variant ?? "",
            p.specification ?? "",
            fromMilli(part.qty),
            ...(multi ? perLoc.map(fromMilli) : []),
            unitShort(unitOf(p)),
            rs(p.latestCostPaisa),
            rs(value),
          ]);
        }
      }
      rows.push([]);
      // Totals sit under the last two columns, however many columns there are.
      const pad = Array(header.length - 2).fill("");
      rows.push([...pad, "TOTAL STOCK VALUE", rs(totalValue)]);
      if (multi) for (const l of locations) rows.push([...pad, `— in ${l.name}`, rs(valueAt.get(l.id) ?? 0)]);
      break;
    }

    case "aging": {
      const aging = await getAging();
      rows = [["Customer", "Phone", "0-30 (Rs)", "31-60 (Rs)", "61-90 (Rs)", "90+ (Rs)", "Total (Rs)", "Oldest (days)", "Credit limit (Rs)", "Over limit"]];
      for (const a of aging) {
        rows.push([
          a.name, a.phone ?? "", rs(a.current), rs(a.d30), rs(a.d60), rs(a.d90), rs(a.total),
          a.oldestDays === null ? "" : a.oldestDays >= 999 ? "opening" : a.oldestDays,
          a.creditLimitPaisa ? rs(a.creditLimitPaisa) : "", a.overLimit ? "YES" : "",
        ]);
      }
      break;
    }

    case "customers": {
      const customers = await prisma.customer.findMany({ where: { isCashCustomer: false }, orderBy: { name: "asc" } });
      const ledgers = await getCustomerLedgers();
      rows = [["Customer", "Phone", "Opening (Rs)", "Billed (Rs)", "Paid (Rs)", "Credited (Rs)", "Balance (Rs)"]];
      for (const c of customers) {
        const l = ledgers.get(c.id);
        rows.push([
          c.name, c.phone ?? "",
          rs(l?.openingPaisa ?? 0), rs(l?.chargedPaisa ?? 0), rs(l?.paidPaisa ?? 0),
          rs(l?.creditedPaisa ?? 0), rs(l?.balancePaisa ?? 0),
        ]);
      }
      break;
    }

    case "invoices": {
      const invoices = await prisma.invoice.findMany({
        orderBy: { date: "desc" },
        include: { customer: true, items: true, payments: PAYMENTS_WITH_CHEQUE },
      });
      const laterPaid = await getLaterPaidByInvoice();
      rows = [["Bill #", "Old bill #", "Date", "Customer", "Status", "Total (Rs)", "Paid (Rs)", "Owing (Rs)"]];
      for (const i of invoices) {
        const total = docTotal(i);
        const paid = sumPaid(i.payments) + (laterPaid.get(i.id) ?? 0);
        rows.push([
          i.number, i.oldBillNo ?? "", dateInputValue(i.date), i.customer.name, i.status,
          rs(total), rs(paid), rs(i.status !== "ACTIVE" ? 0 : total - paid), // VOIDED and RECORD charge nobody
        ]);
      }
      break;
    }

    case "expenses": {
      const expenses = await prisma.expense.findMany({ orderBy: { date: "desc" }, include: { paidFrom: true } });
      rows = [["Date", "Category", "Business / personal", "Note", "Paid to", "Paid from", "How", "Cheque no.", "Amount (Rs)", "Status", "Void reason"]];
      for (const e of expenses) {
        rows.push([
          dateInputValue(e.date), e.category, e.personal ? "Personal" : "Business", e.note ?? "", e.paidTo ?? "",
          e.paidFrom?.name ?? "Cash", e.payMethod ?? "CASH", e.chequeNo ?? "",
          rs(e.amountPaisa), e.voidedAt ? "VOIDED" : "ACTIVE", e.voidReason ?? "",
        ]);
      }
      break;
    }

    case "income-statement": {
      const period = resolvePeriod({
        month: url.searchParams.get("month") ?? undefined,
        year: url.searchParams.get("year") ?? undefined,
      });
      const { statement, perProduct } = await getIncomeStatement(period.from, period.to);
      rows = [
        [`Income statement — ${period.label}`],
        [],
        ["Sales", rs(statement.salesPaisa)],
        ["Cost of goods sold", rs(-statement.cogsPaisa)],
        ["Gross profit", rs(statement.grossPaisa)],
        ["Operating expenses", rs(-statement.expensesPaisa)],
        ["Free samples (marketing)", rs(-statement.samplesCostPaisa)],
        ["Stock losses and corrections", rs(-statement.stockLossPaisa || 0)],
        ["Net profit", rs(statement.netPaisa)],
        [],
        ["Profit per product"],
        ["Code", "Product", "Details", "Qty sold", "Unit", "Revenue (Rs)", "COGS (Rs)", "Profit (Rs)"],
      ];
      for (const p of perProduct) {
        rows.push([
          p.code,
          p.name,
          p.details,
          p.qtyMilli === null ? "" : fromMilli(p.qtyMilli),
          p.qtyMilli === null ? "" : unitShort(p.unit),
          rs(p.revenuePaisa),
          rs(p.cogsPaisa),
          rs(p.profitPaisa),
        ]);
      }
      name = `income-statement-${period.label.replace(/\s+/g, "-")}`;
      break;
    }

    case "balance-sheet": {
      const b = await getBalanceSheet();
      const section = (title: string, lines: { label: string; amountPaisa: number }[], totalLabel: string, total: number) => [
        [title],
        ...lines.map((l) => [l.label, rs(l.amountPaisa)]),
        [totalLabel, rs(total)],
        [],
      ];
      rows = [
        [`Balance sheet as at ${dateInputValue(b.asAt)}`],
        ["", "Amount (Rs)"],
        [],
        ...section("ASSETS", b.assets, "Total assets", b.totalAssetsPaisa),
        ...section("LIABILITIES", b.liabilities, "Total liabilities", b.totalLiabilitiesPaisa),
        ...section("OWNER'S EQUITY", [...b.equity, ...b.oneSided], "Total owner's equity", b.totalEquityPaisa),
        ["Liabilities + owner's equity", rs(b.totalLiabilitiesPaisa + b.totalEquityPaisa)],
      ];
      break;
    }

    default:
      return Response.json({ error: "Unknown export type" }, { status: 404 });
  }

  const body = "﻿" + csv(rows); // BOM so Excel opens UTF-8 correctly
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}-${todayInputValue()}.csv"`,
    },
  });
}
