import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { prisma } from "@/lib/prisma";
import { can } from "@/lib/permissions";
import { getIncomeStatement, getSalesTotals, resolvePeriod } from "@/lib/reports";
import { getBalanceSheet } from "@/lib/balance-sheet";
import { CUSTOM_ITEMS, getSalesReport, NO_BRAND } from "@/lib/sales-report";
import { docTotal, getAging, getOutstandingBills, lineTotal } from "@/lib/receivables";
import { buildStatement } from "@/lib/statement";
import { getCreditPurchases, getSupplierBalance, getSupplierBalances } from "@/lib/suppliers";
import { getLocationStockMap, getLowStock, getStockMap } from "@/lib/stock";
import { buildLedgers } from "@/lib/product-ledger";
import { getAccountBalances } from "@/lib/money-accounts";
import { listLocations, PRODUCT_INCLUDE } from "@/lib/products";
import { productDetails, productLabel } from "@/lib/product-label";
import { formatQtyUnit, lineAmount } from "@/lib/qty";
import { sameText } from "@/lib/same-text";
import { dateInputValue, dayEnd, dayStart } from "@/lib/dates";
import type { McpActor } from "@/lib/mcp/oauth";
import {
  aggregateByProductLocation,
  assertDateOrder,
  assertPerm,
  canSeeCosts,
  dateSchema,
  idSchema,
  limitSchema,
  McpToolError,
  money,
  monthSchema,
  READ_ONLY_ANNOTATIONS,
  runTool,
  yearSchema,
} from "@/lib/mcp/helpers";

export function registerReportTools(server: McpServer, actor: McpActor, origin: string) {
  const showCosts = canSeeCosts(actor);

  // 9. get_dashboard_summary
  server.registerTool(
    "get_dashboard_summary",
    {
      title: "Get shop dashboard summary",
      description:
        "Returns today's and monthly sales, receivables, supplier payables, cash & bank balances, low-stock alerts, and upcoming cheques — strictly filtered to the caller's permissions.",
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    () =>
      runTool(async () => {
        const seeSales = can(actor.access, "billing") || can(actor.access, "reports");
        const seeAging = can(actor.access, "aging");
        const seeSuppliers = can(actor.access, "suppliers");
        const seeCash = can(actor.access, "cashBank");
        const seeProducts = can(actor.access, "products");
        const seeCustomers = can(actor.access, "customers");
        const seeCheques = can(actor.access, "cheques");

        const now = new Date();
        const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const startMonth = new Date(now.getFullYear(), now.getMonth(), 1);
        const startLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const endLastMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
        const weekAhead = new Date(now.getTime() + 7 * 86_400_000);

        const [
          sales,
          aging,
          supplierBalances,
          accounts,
          lowStock,
          productCount,
          customerCount,
          upcomingCheques,
          pendingChequeCount,
        ] = await Promise.all([
          seeSales
            ? getSalesTotals({ startToday, startMonth, startLastMonth, endLastMonth })
            : Promise.resolve(null),
          seeAging ? getAging(now) : Promise.resolve(null),
          seeSuppliers ? getSupplierBalances() : Promise.resolve(null),
          seeCash ? getAccountBalances() : Promise.resolve(null),
          seeProducts ? getLowStock() : Promise.resolve(null),
          seeProducts ? prisma.product.count({ where: { active: true } }) : Promise.resolve(null),
          seeCustomers ? prisma.customer.count({ where: { isCashCustomer: false } }) : Promise.resolve(null),
          seeCheques
            ? prisma.cheque.findMany({
                where: { status: "PENDING", chequeDate: { lte: weekAhead } },
                orderBy: { chequeDate: "asc" },
                take: 10,
              })
            : Promise.resolve(null),
          seeCheques ? prisma.cheque.count({ where: { status: "PENDING" } }) : Promise.resolve(null),
        ]);

        const out: Record<string, unknown> = {
          asOf: now.toISOString(),
          date: dateInputValue(now),
        };

        if (sales) {
          const deltaPct =
            sales.lastMonth > 0 ? Math.round(((sales.month - sales.lastMonth) / sales.lastMonth) * 100) : null;
          out.sales = {
            today: money(sales.today),
            thisMonth: money(sales.month),
            lastMonth: money(sales.lastMonth),
            monthVsLastMonthPct: deltaPct,
          };
        }

        if (aging) {
          const totalOwedPaisa = aging.reduce((s, a) => s + a.total, 0);
          const overdue30PlusPaisa = aging.reduce((s, a) => s + a.d30 + a.d60 + a.d90, 0);
          out.receivables = {
            customersOwing: aging.length,
            totalOwed: money(totalOwedPaisa),
            overdue30Plus: money(overdue30PlusPaisa),
            topDebtors: aging.slice(0, 5).map((a) => ({
              customerId: a.customerId,
              name: a.name,
              phone: a.phone,
              total: money(a.total),
              oldestDays: a.oldestDays,
              overLimit: a.overLimit,
            })),
          };
        }

        if (supplierBalances) {
          let totalPayablePaisa = 0;
          let totalAdvancePaisa = 0;
          let owingCount = 0;
          for (const bal of supplierBalances.values()) {
            if (bal > 0) {
              totalPayablePaisa += bal;
              owingCount++;
            } else if (bal < 0) {
              totalAdvancePaisa += -bal;
            }
          }
          out.payables = {
            suppliersOwed: owingCount,
            totalPayable: money(totalPayablePaisa),
            totalAdvancePaid: money(totalAdvancePaisa),
          };
        }

        if (accounts) {
          // Sum across all accounts (incl. hidden with non-zero balance), matching Dashboard & Cash & Bank.
          const cashPaisa = accounts.filter((a) => a.kind === "CASH").reduce((s, a) => s + a.balancePaisa, 0);
          const bankPaisa = accounts.filter((a) => a.kind === "BANK").reduce((s, a) => s + a.balancePaisa, 0);
          const visible = accounts.filter((a) => a.active || a.balancePaisa !== 0);
          out.cashBank = {
            totalCash: money(cashPaisa),
            totalBank: money(bankPaisa),
            combined: money(cashPaisa + bankPaisa),
            accounts: visible.map((a) => ({
              id: a.id,
              name: a.name,
              kind: a.kind,
              active: a.active,
              balance: money(a.balancePaisa),
            })),
          };
        }

        if (lowStock !== null && productCount !== null) {
          out.inventory = {
            activeProducts: productCount,
            lowStockCount: lowStock.length,
            lowStockTop: lowStock.slice(0, 10).map((p) => ({
              productId: p.id,
              name: p.name,
              details: productDetails(p),
              qtyMilli: p.qty,
              qtyFormatted: formatQtyUnit(p.qty, p.unit),
              minStockMilli: p.minStockMilli,
              minStockFormatted: formatQtyUnit(p.minStockMilli, p.unit),
            })),
          };
        }

        if (customerCount !== null) {
          out.customerCount = customerCount;
        }

        if (upcomingCheques !== null && pendingChequeCount !== null) {
          out.cheques = {
            totalPendingCount: pendingChequeCount,
            dueWithin7Days: upcomingCheques.map((c) => ({
              id: c.id,
              number: c.number,
              bank: c.bank,
              direction: c.direction,
              partyName: c.partyName,
              chequeDate: dateInputValue(c.chequeDate),
              amount: money(c.amountPaisa),
            })),
          };
        }

        return out;
      })
  );

  // 10. get_income_statement
  if (can(actor.access, "reports") && showCosts) {
    server.registerTool(
      "get_income_statement",
      {
        title: "Get income statement & product profit",
        description:
          "Returns the income statement (sales, COGS, gross profit, expenses, free-sample cost, stock losses and corrections, net profit) and per-product profit breakdown for a month (YYYY-MM) or year (YYYY). Requires reports and cost permissions.",
        inputSchema: z.strictObject({
          month: monthSchema.optional(),
          year: yearSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "reports");
          assertPerm(actor, "costs");
          if (args.month && args.year) {
            throw new McpToolError("Provide either 'month' or 'year', not both.");
          }
          const period = resolvePeriod({ month: args.month, year: args.year });
          const { statement, perProduct } = await getIncomeStatement(period.from, period.to);
          const grossMarginPct =
            statement.salesPaisa > 0 ? Number(((statement.grossPaisa / statement.salesPaisa) * 100).toFixed(2)) : 0;
          const netMarginPct =
            statement.salesPaisa > 0 ? Number(((statement.netPaisa / statement.salesPaisa) * 100).toFixed(2)) : 0;

          return {
            period: {
              mode: period.mode,
              label: period.label,
              from: dateInputValue(period.from),
              to: dateInputValue(period.to),
            },
            statement: {
              sales: money(statement.salesPaisa),
              cogs: money(statement.cogsPaisa),
              grossProfit: money(statement.grossPaisa),
              grossMarginPct,
              expenses: money(statement.expensesPaisa),
              samplesCost: money(statement.samplesCostPaisa),
              stockLosses: money(statement.stockLossPaisa), // negative = a gain
              netProfit: money(statement.netPaisa),
              netMarginPct,
            },
            perProduct: perProduct.map((p) => ({
              productId: p.productId,
              code: p.code,
              name: p.name,
              details: p.details,
              unit: p.unit,
              qtyMilli: p.qtyMilli,
              qtyFormatted: p.qtyMilli !== null ? formatQtyUnit(p.qtyMilli, p.unit) : null,
              revenue: money(p.revenuePaisa),
              cogs: money(p.cogsPaisa),
              profit: money(p.profitPaisa),
            })),
            reportUrl: `${origin}/reports`,
          };
        })
    );
  }

  // 10b. get_balance_sheet: every bank balance is on it, so owner only, as on the web
  if (actor.role === "OWNER") {
    server.registerTool(
      "get_balance_sheet",
      {
        title: "Get balance sheet (as of now)",
        description:
          "Returns the balance sheet as it stands now: assets (cash and bank, uncleared cheques, customer dues, stock), liabilities (supplier dues, customer advances) and owner's equity. 'oneSided' lists amounts where only one side was ever recorded; 'unexplained' should be zero. Owner only. Past dates are not available.",
        inputSchema: z.strictObject({}),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      () =>
        runTool(async () => {
          if (actor.role !== "OWNER") throw new McpToolError("Permission denied: owner only.");
          const b = await getBalanceSheet();
          const lines = (rows: { label: string; amountPaisa: number }[]) =>
            rows.map((r) => ({ label: r.label, amount: money(r.amountPaisa) }));
          return {
            asAt: dateInputValue(b.asAt),
            assets: lines(b.assets),
            totalAssets: money(b.totalAssetsPaisa),
            liabilities: lines(b.liabilities),
            totalLiabilities: money(b.totalLiabilitiesPaisa),
            equity: lines(b.equity),
            oneSided: b.oneSided.map((r) => ({ label: r.label, amount: money(r.amountPaisa), why: r.why })),
            totalEquity: money(b.totalEquityPaisa),
            unexplained: money(b.unexplainedPaisa),
            reportUrl: `${origin}/reports/balance-sheet`,
          };
        })
    );
  }

  // 11. get_sales_report
  if (can(actor.access, "reports")) {
    server.registerTool(
      "get_sales_report",
      {
        title: "Get sales report by brand, party, or bill",
        description:
          "Returns sales, returns, and net sales broken down by brand, party (customer), or individual bill for a date range. Cost, profit, and margin are included only when the caller has cost permission.",
        inputSchema: z.strictObject({
          view: z.enum(["brand", "party", "bill"]).default("brand"),
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          brand: z.string().trim().min(1).max(64).optional(),
          customerId: idSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "reports");
          assertDateOrder(args.from, args.to);

          if (args.customerId) {
            const exists = await prisma.customer.findUnique({ where: { id: args.customerId }, select: { id: true } });
            if (!exists) throw new McpToolError("Customer not found.");
          }
          if (args.brand && args.brand !== NO_BRAND && args.brand !== CUSTOM_ITEMS) {
            const exists = await prisma.brand.findUnique({ where: { id: args.brand }, select: { id: true } });
            if (!exists) throw new McpToolError("Brand not found.");
          }

          const now = new Date();
          const defaultFrom = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
          const defaultTo = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
          const from = args.from ? dayStart(args.from) : defaultFrom;
          const to = args.to ? dayEnd(args.to) : defaultTo;
          if (from > to) {
            throw new McpToolError("Invalid date range: 'from' must be on or before 'to'.");
          }

          const { rows, totals } = await getSalesReport({
            from,
            to,
            view: args.view,
            brand: args.brand,
            customerId: args.customerId,
          });

          const mapRow = (r: (typeof rows)[number], isTotals = false) => ({
            key: r.key,
            name: r.name,
            ...(args.view === "bill" && !isTotals
              ? {
                  billId: r.billId,
                  billNo: r.billNo,
                  returnNo: r.returnNo,
                  date: r.date ? dateInputValue(r.date) : null,
                  partyId: r.partyId,
                  partyName: r.partyName,
                }
              : { bills: r.bills }),
            quantities: r.qty.map((q) => ({
              qtyMilli: q.qtyMilli,
              unit: q.unit,
              formatted: formatQtyUnit(q.qtyMilli, q.unit),
            })),
            sales: money(r.salesPaisa),
            returns: money(r.returnsPaisa),
            net: money(r.netPaisa),
            ...(showCosts
              ? {
                  cogs: money(r.cogsPaisa),
                  profit: money(r.profitPaisa),
                  marginPct: r.netPaisa > 0 ? Number(((r.profitPaisa / r.netPaisa) * 100).toFixed(2)) : 0,
                }
              : {}),
          });

          return {
            view: args.view,
            from: dateInputValue(from),
            to: dateInputValue(to),
            rowCount: rows.length,
            totals: mapRow(totals, true),
            rows: rows.map((r) => mapRow(r, false)),
          };
        })
    );
  }

  // 12. get_receivables_aging
  if (can(actor.access, "aging")) {
    server.registerTool(
      "get_receivables_aging",
      {
        title: "Get receivables aging (Who owes me)",
        description:
          "Returns all customers who currently owe money, broken down into 0-30, 31-60, 61-90, and 90+ day aging buckets, plus optional unpaid bill details.",
        inputSchema: z.strictObject({
          minDays: z.number().int().min(0).max(3650).optional(),
          customerId: idSchema.optional(),
          includeBills: z.boolean().optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "aging");
          if (args.customerId) {
            const exists = await prisma.customer.findUnique({ where: { id: args.customerId }, select: { id: true } });
            if (!exists) throw new McpToolError("Customer not found.");
          }

          const now = new Date();
          // Run getOutstandingBills once and bucket identically to getAging() to avoid duplicate DB queries.
          const billsAll = await getOutstandingBills(now);
          const bucketOf = (days: number): "current" | "d30" | "d60" | "d90" =>
            days <= 30 ? "current" : days <= 60 ? "d30" : days <= 90 ? "d60" : "d90";

          const agingAll = billsAll
            .map((c) => {
              const buckets = { current: 0, d30: 0, d60: 0, d90: 0, total: 0 };
              let oldestDays: number | null = null;
              if (c.openingLeftPaisa > 0) {
                buckets.d90 += c.openingLeftPaisa;
                oldestDays = 999;
              }
              for (const b of c.bills) {
                buckets[bucketOf(b.days)] += b.balancePaisa;
                if (oldestDays === null || b.days > oldestDays) oldestDays = b.days;
              }
              buckets.total = buckets.current + buckets.d30 + buckets.d60 + buckets.d90;
              return {
                customerId: c.customerId,
                name: c.name,
                phone: c.phone,
                creditLimitPaisa: c.creditLimitPaisa,
                overLimit: c.creditLimitPaisa > 0 && buckets.total > c.creditLimitPaisa,
                oldestDays,
                ...buckets,
              };
            })
            .sort((a, b) => b.total - a.total);
          const billsByCustomer = new Map(billsAll.map((b) => [b.customerId, b]));

          let rows = agingAll;
          if (args.customerId) rows = rows.filter((r) => r.customerId === args.customerId);
          if (args.minDays !== undefined) {
            rows = rows.filter((r) => (r.oldestDays ?? 0) >= args.minDays!);
          }

          const grandTotalPaisa = rows.reduce((s, r) => s + r.total, 0);
          return {
            asOf: dateInputValue(now),
            customerCount: rows.length,
            grandTotal: money(grandTotalPaisa),
            buckets: {
              days0to30: money(rows.reduce((s, r) => s + r.current, 0)),
              days31to60: money(rows.reduce((s, r) => s + r.d30, 0)),
              days61to90: money(rows.reduce((s, r) => s + r.d60, 0)),
              days90Plus: money(rows.reduce((s, r) => s + r.d90, 0)),
            },
            customers: rows.map((r) => {
              const out = billsByCustomer.get(r.customerId);
              const filteredBills =
                out && args.minDays !== undefined
                  ? out.bills.filter((b) => b.days >= args.minDays!)
                  : out?.bills ?? [];
              return {
                customerId: r.customerId,
                name: r.name,
                phone: r.phone,
                creditLimit: money(r.creditLimitPaisa),
                overLimit: r.overLimit,
                oldestDays: r.oldestDays,
                days0to30: money(r.current),
                days31to60: money(r.d30),
                days61to90: money(r.d60),
                days90Plus: money(r.d90),
                total: money(r.total),
                ...(args.includeBills !== false
                  ? {
                      openingRemaining: money(out?.openingLeftPaisa ?? 0),
                      unpaidBills: filteredBills.map((b) => ({
                        invoiceId: b.id,
                        number: b.number,
                        oldBillNo: b.oldBillNo,
                        date: dateInputValue(b.date),
                        daysDue: b.days,
                        billTotal: money(b.totalPaisa),
                        balanceDue: money(b.balancePaisa),
                      })),
                    }
                  : {}),
              };
            }),
            agingUrl: `${origin}/aging`,
            outstandingBillsUrl: `${origin}/aging/bills`,
          };
        })
    );
  }

  // 13. get_customer_statement
  if (can(actor.access, "customers")) {
    server.registerTool(
      "get_customer_statement",
      {
        title: "Get customer ledger statement",
        description:
          "Returns a customer's chronological statement (bills, payments, returns, reversals, bounced cheques), opening/closing balance, and unpaid bill summary.",
        inputSchema: z.strictObject({
          customerId: idSchema,
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          showVoided: z.boolean().optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "customers");
          assertDateOrder(args.from, args.to);
          const stmt = await buildStatement(args.customerId, {
            from: args.from,
            to: args.to,
            showVoided: args.showVoided,
          });
          if (!stmt) throw new McpToolError("Customer not found.");

          return {
            customer: {
              id: stmt.customer.id,
              name: stmt.customer.name,
              phone: stmt.customer.phone,
              active: stmt.customer.active,
              creditLimit: money(stmt.customer.creditLimitPaisa),
            },
            range: { from: args.from ?? null, to: args.to ?? null },
            openingBalance: money(stmt.opening),
            closingBalance: money(stmt.closing),
            currentBalance: money(stmt.totals.outstanding),
            voidedBillCount: stmt.voidedCount,
            totals: {
              totalBilled: money(stmt.totals.totalBilled),
              paidAtBilling: money(stmt.totals.paidAtBilling),
              lumpSumPayments: money(stmt.totals.lumpTotal),
              returnsCredited: money(stmt.totals.returnsTotal),
              totalReceived: money(stmt.totals.totalReceived),
              outstanding: money(stmt.totals.outstanding),
            },
            unpaidBills: stmt.bills
              .filter((b) => b.owing > 0)
              .map((b) => ({
                invoiceId: b.id,
                number: b.number,
                date: dateInputValue(b.date),
                total: money(b.total),
                paid: money(b.paid),
                owing: money(b.owing),
              })),
            rows: stmt.rows.map((r) => ({
              date: dateInputValue(r.date),
              kind: r.kind,
              note: r.note,
              debit: money(r.debit),
              credit: money(r.credit),
              runningBalance: money(r.balance),
              voided: r.voided,
              billId: r.billId,
              paymentId: r.paymentId,
            })),
            statementUrl: `${origin}/customers/${stmt.customer.id}`,
          };
        })
    );
  }

  // 14. get_supplier_statement
  if (can(actor.access, "suppliers")) {
    server.registerTool(
      "get_supplier_statement",
      {
        title: "Get supplier payable statement",
        description:
          "Returns a supplier's current payable balance, credit purchases with paid/owing amounts, and chronological ledger entries.",
        inputSchema: z.strictObject({
          supplierId: idSchema,
          from: dateSchema.optional(),
          to: dateSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "suppliers");
          assertDateOrder(args.from, args.to);
          const supplier = await prisma.supplier.findUnique({ where: { id: args.supplierId } });
          if (!supplier) throw new McpToolError("Supplier not found.");

          const [payablePaisa, creditPurchases, entries] = await Promise.all([
            getSupplierBalance(supplier.id),
            getCreditPurchases(supplier.id),
            prisma.supplierLedgerEntry.findMany({
              where: {
                supplierId: supplier.id,
                ...(args.from || args.to
                  ? {
                      date: {
                        ...(args.from ? { gte: dayStart(args.from) } : {}),
                        ...(args.to ? { lte: dayEnd(args.to) } : {}),
                      },
                    }
                  : {}),
              },
              include: {
                purchase: { select: { number: true, status: true } },
              },
              orderBy: [{ date: "asc" }, { id: "asc" }],
            }),
          ]);

          return {
            supplier: {
              id: supplier.id,
              name: supplier.name,
              phone: supplier.phone,
              notes: supplier.notes,
              active: supplier.active,
            },
            payable: money(payablePaisa),
            creditPurchases: creditPurchases.map((p) => ({
              purchaseId: p.id,
              number: p.number,
              date: dateInputValue(p.date),
              voided: p.voided,
              charge: money(p.chargePaisa),
              paid: money(p.paidPaisa),
              owing: money(p.owingPaisa),
            })),
            ledgerEntries: entries.map((e) => ({
              id: e.id,
              date: dateInputValue(e.date),
              direction: e.direction,
              amount: money(e.amountPaisa),
              method: e.method,
              purchaseNumber: e.purchase?.number ?? null,
              note: e.note,
            })),
            statementUrl: `${origin}/suppliers/${supplier.id}`,
          };
        })
    );
  }

  // 15. get_stock_summary
  if (can(actor.access, "products")) {
    server.registerTool(
      "get_stock_summary",
      {
        title: "Get stock summary, low stock, and valuation",
        description:
          "Returns product stock levels across locations (hidden products only while they still hold stock), low-stock count, and (if caller has cost access) total inventory valuation.",
        inputSchema: z.strictObject({
          locationId: idSchema.optional(),
          onlyLowStock: z.boolean().optional(),
          limit: limitSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "products");
          const limit = args.limit ?? 50;

          const locations = await listLocations();
          if (args.locationId && !locations.some((l) => l.id === args.locationId)) {
            throw new McpToolError("Location not found.");
          }

          const [everyProduct, stockMap, locStockMap, lowStock] = await Promise.all([
            prisma.product.findMany({
              include: PRODUCT_INCLUDE,
              orderBy: [{ name: "asc" }, { code: "asc" }],
            }),
            getStockMap(),
            getLocationStockMap(),
            getLowStock(),
          ]);

          // Aggregate all location movements regardless of colorId, matching products/page.tsx & reports/page.tsx.
          const byProdLoc = aggregateByProductLocation(locStockMap);

          const qtyOf = (id: string) => (args.locationId ? byProdLoc.get(`${id}|${args.locationId}`) : stockMap.get(id)) ?? 0;
          // A hidden product that still holds stock is part of its value, as on the Reports page.
          const products = everyProduct.filter((p) => p.active || qtyOf(p.id) !== 0);

          let totalValuationPaisa = 0;
          const items = products.map((p) => {
            const unit = p.category?.unit?.short ?? "pcs";
            const qtyMilli = qtyOf(p.id);

            const valuationPaisa = lineAmount(qtyMilli, p.latestCostPaisa);
            totalValuationPaisa += valuationPaisa;

            return {
              productId: p.id,
              code: p.code,
              label: productLabel(p),
              ...(p.active ? {} : { hidden: true }),
              unit,
              qtyMilli,
              qtyFormatted: formatQtyUnit(qtyMilli, unit),
              minStockMilli: p.minStockMilli,
              minStockFormatted: formatQtyUnit(p.minStockMilli, unit),
              isLowStock: p.active && (stockMap.get(p.id) ?? 0) <= p.minStockMilli,
              ...(showCosts
                ? {
                    latestCost: money(p.latestCostPaisa),
                    valuation: money(valuationPaisa),
                  }
                : {}),
            };
          });

          const filtered = args.onlyLowStock ? items.filter((i) => i.isLowStock) : items;

          return {
            locationId: args.locationId ?? "ALL",
            activeProductCount: products.filter((p) => p.active).length,
            lowStockCount: lowStock.length,
            ...(showCosts ? { totalValuation: money(totalValuationPaisa) } : {}),
            returned: Math.min(filtered.length, limit),
            items: filtered.slice(0, limit),
          };
        })
    );
  }

  // 16. get_stock_ledger
  if (can(actor.access, "stockLedger")) {
    server.registerTool(
      "get_stock_ledger",
      {
        title: "Get stock movement ledger",
        description:
          "Returns chronological stock in/out ledger with running balance for a specific product or brand, optionally filtered by location, color, and date range.",
        inputSchema: z.strictObject({
          productId: idSchema.optional(),
          brandId: idSchema.optional(),
          locationId: idSchema.optional(),
          colorId: idSchema.optional(),
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          limit: limitSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "stockLedger");
          assertDateOrder(args.from, args.to);
          if (!args.productId && !args.brandId) {
            throw new McpToolError("Provide either productId or brandId.");
          }
          if (args.productId && args.brandId) {
            throw new McpToolError("Provide either productId or brandId, not both.");
          }

          let productIds: string[] = [];
          if (args.productId) {
            const p = await prisma.product.findUnique({ where: { id: args.productId }, select: { id: true } });
            if (!p) throw new McpToolError("Product not found.");
            productIds = [p.id];
          } else if (args.brandId) {
            const b = await prisma.brand.findUnique({ where: { id: args.brandId }, select: { id: true } });
            if (!b) throw new McpToolError("Brand not found.");
            const rows = await prisma.product.findMany({
              where: { brandId: b.id },
              select: { id: true },
              orderBy: { code: "asc" },
              take: 20,
            });
            productIds = rows.map((r) => r.id);
          }

          if (args.locationId) {
            const exists = await prisma.location.findUnique({ where: { id: args.locationId }, select: { id: true } });
            if (!exists) throw new McpToolError("Location not found.");
          }
          if (args.colorId) {
            const exists = await prisma.color.findUnique({ where: { id: args.colorId }, select: { id: true } });
            if (!exists) throw new McpToolError("Color not found.");
          }

          const rowLimit = args.limit ?? 50;
          const ledgers = await buildLedgers(productIds, {
            from: args.from,
            to: args.to,
            locationId: args.locationId,
            colorId: args.colorId,
          });

          return {
            productCount: ledgers.length,
            ledgers: ledgers.map((l) => {
              const unit = l.product.category?.unit?.short ?? "pcs";
              return {
                productId: l.product.id,
                code: l.product.code,
                label: productLabel(l.product),
                unit,
                openingMilli: l.opening,
                openingFormatted: formatQtyUnit(l.opening, unit),
                totalInMilli: l.totalIn,
                totalOutMilli: l.totalOut,
                closingMilli: l.closing,
                closingFormatted: formatQtyUnit(l.closing, unit),
                totalRowCount: l.rows.length,
                rows: l.rows.slice(-rowLimit).map((r) => ({
                  id: r.id,
                  date: dateInputValue(r.date),
                  voucher: r.voucher,
                  party: r.party,
                  location: r.location,
                  color: r.color,
                  inMilli: r.inMilli,
                  outMilli: r.outMilli,
                  balanceMilli: r.balance,
                  balanceFormatted: formatQtyUnit(r.balance, unit),
                  rate: r.ratePaisa !== null ? money(r.ratePaisa) : null,
                  ...(showCosts ? { cost: money(r.costPaisa) } : {}),
                })),
              };
            }),
          };
        })
    );
  }

  // 17. list_cash_bank_movements
  if (can(actor.access, "cashBank")) {
    server.registerTool(
      "list_cash_bank_movements",
      {
        title: "List Cash & Bank balances and movements",
        description:
          "Returns live balances of all Cash/Bank/Wallet accounts and recent money movements filtered by account, type, or date range.",
        inputSchema: z.strictObject({
          accountId: idSchema.optional(),
          type: z
            .enum([
              "SALE_RECEIPT",
              "CUSTOMER_PAYMENT",
              "SUPPLIER_PAYMENT",
              "EXPENSE",
              "DRAWING",
              "CHEQUE_CLEAR",
              "TRANSFER",
              "ADJUST",
              "REFUND",
              "VOID_REVERSAL",
              "PURCHASE_PAYMENT",
            ])
            .optional(),
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          limit: limitSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "cashBank");
          assertDateOrder(args.from, args.to);
          const limit = args.limit ?? 30;

          const accounts = await getAccountBalances();
          if (args.accountId && !accounts.some((a) => a.id === args.accountId)) {
            throw new McpToolError("Money account not found.");
          }

          const movements = await prisma.moneyMovement.findMany({
            where: {
              ...(args.accountId ? { accountId: args.accountId } : {}),
              ...(args.type ? { type: args.type } : {}),
              ...(args.from || args.to
                ? {
                    date: {
                      ...(args.from ? { gte: dayStart(args.from) } : {}),
                      ...(args.to ? { lte: dayEnd(args.to) } : {}),
                    },
                  }
                : {}),
            },
            include: { account: { select: { id: true, name: true, kind: true } } },
            orderBy: [{ date: "desc" }, { id: "desc" }],
            take: limit,
          });

          return {
            accounts: accounts.map((a) => ({
              id: a.id,
              name: a.name,
              kind: a.kind,
              active: a.active,
              balance: money(a.balancePaisa),
            })),
            returnedMovements: movements.length,
            movements: movements.map((m) => ({
              id: m.id,
              date: dateInputValue(m.date),
              account: m.account,
              type: m.type,
              amount: money(m.amountPaisa),
              note: m.note,
            })),
          };
        })
    );
  }

  // 18. list_cheques
  if (can(actor.access, "cheques")) {
    server.registerTool(
      "list_cheques",
      {
        title: "List cheques received and issued",
        description: "Lists pending, cleared, or bounced cheques filtered by status, direction, and cheque date range.",
        inputSchema: z.strictObject({
          status: z.enum(["PENDING", "CLEARED", "BOUNCED"]).optional(),
          direction: z.enum(["RECEIVED", "ISSUED"]).optional(),
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          limit: limitSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "cheques");
          assertDateOrder(args.from, args.to);
          const limit = args.limit ?? 30;

          const where = {
            ...(args.status ? { status: args.status } : {}),
            ...(args.direction ? { direction: args.direction } : {}),
            ...(args.from || args.to
              ? {
                  chequeDate: {
                    ...(args.from ? { gte: dayStart(args.from) } : {}),
                    ...(args.to ? { lte: dayEnd(args.to) } : {}),
                  },
                }
              : {}),
          };

          const [cheques, agg] = await Promise.all([
            prisma.cheque.findMany({
              where,
              include: {
                account: { select: { id: true, name: true, kind: true } },
              },
              orderBy: [{ chequeDate: "asc" }, { createdAt: "desc" }],
              take: limit,
            }),
            prisma.cheque.aggregate({
              where,
              _sum: { amountPaisa: true },
              _count: true,
            }),
          ]);

          const totalMatched = agg._count;
          const totalPaisa = agg._sum.amountPaisa ?? 0;
          return {
            totalMatched,
            returned: cheques.length,
            truncated: totalMatched > cheques.length,
            totalAmount: money(totalPaisa),
            cheques: cheques.map((c) => ({
              id: c.id,
              number: c.number,
              bank: c.bank,
              direction: c.direction,
              status: c.status,
              partyName: c.partyName,
              chequeDate: dateInputValue(c.chequeDate),
              clearedAt: c.clearedAt ? dateInputValue(c.clearedAt) : null,
              amount: money(c.amountPaisa),
              account: c.account,
            })),
          };
        })
    );
  }

  // 19. list_expenses
  if (can(actor.access, "expenses")) {
    server.registerTool(
      "list_expenses",
      {
        title: "List business expenses and owner drawings",
        description:
          "Lists expenses and personal owner drawings filtered by head/category, money account, personal flag, and date range.",
        inputSchema: z.strictObject({
          category: z.string().trim().min(1).max(80).optional(),
          accountId: idSchema.optional(),
          personal: z.boolean().optional(),
          includeVoided: z.boolean().optional(),
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          limit: limitSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "expenses");
          assertDateOrder(args.from, args.to);
          const limit = args.limit ?? 30;

          if (args.accountId) {
            const exists = await prisma.moneyAccount.findUnique({ where: { id: args.accountId }, select: { id: true } });
            if (!exists) throw new McpToolError("Money account not found.");
          }

          const where = {
            ...(args.category ? { category: sameText(args.category) } : {}),
            ...(args.accountId ? { paidFromId: args.accountId } : {}),
            ...(args.personal !== undefined ? { personal: args.personal } : {}),
            ...(args.includeVoided ? {} : { voidedAt: null }),
            ...(args.from || args.to
              ? {
                  date: {
                    ...(args.from ? { gte: dayStart(args.from) } : {}),
                    ...(args.to ? { lte: dayEnd(args.to) } : {}),
                  },
                }
              : {}),
          };

          const [expenses, totalMatched, activeSums] = await Promise.all([
            prisma.expense.findMany({
              where,
              include: { paidFrom: { select: { id: true, name: true, kind: true } } },
              orderBy: [{ date: "desc" }, { createdAt: "desc" }],
              take: limit,
            }),
            prisma.expense.count({ where }),
            prisma.expense.groupBy({
              by: ["personal"],
              where: { ...where, voidedAt: null },
              _sum: { amountPaisa: true },
            }),
          ]);

          const businessTotal = activeSums.find((s) => !s.personal)?._sum.amountPaisa ?? 0;
          const personalTotal = activeSums.find((s) => s.personal)?._sum.amountPaisa ?? 0;

          return {
            totalMatched,
            returned: expenses.length,
            truncated: totalMatched > expenses.length,
            businessExpensesTotal: money(businessTotal),
            personalDrawingsTotal: money(personalTotal),
            expenses: expenses.map((e) => ({
              id: e.id,
              date: dateInputValue(e.date),
              category: e.category,
              personal: e.personal,
              amount: money(e.amountPaisa),
              paidFrom: e.paidFrom,
              payMethod: e.payMethod,
              chequeNo: e.chequeNo,
              paidTo: e.paidTo,
              note: e.note,
              voided: e.voidedAt !== null,
              voidReason: e.voidReason,
            })),
          };
        })
    );
  }

  // 20. list_quotations
  if (can(actor.access, "quotations")) {
    server.registerTool(
      "list_quotations",
      {
        title: "List customer quotations",
        description:
          "Lists quotations (open, accepted, or rejected) with customer details, line items, discounts, totals, and Print links.",
        inputSchema: z.strictObject({
          status: z.enum(["OPEN", "ACCEPTED", "REJECTED"]).optional(),
          customerId: idSchema.optional(),
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          limit: limitSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "quotations");
          assertDateOrder(args.from, args.to);
          const limit = args.limit ?? 25;

          if (args.customerId) {
            const exists = await prisma.customer.findUnique({ where: { id: args.customerId }, select: { id: true } });
            if (!exists) throw new McpToolError("Customer not found.");
          }

          const quotations = await prisma.quotation.findMany({
            where: {
              ...(args.status ? { status: args.status } : {}),
              ...(args.customerId ? { customerId: args.customerId } : {}),
              ...(args.from || args.to
                ? {
                    date: {
                      ...(args.from ? { gte: dayStart(args.from) } : {}),
                      ...(args.to ? { lte: dayEnd(args.to) } : {}),
                    },
                  }
                : {}),
            },
            include: {
              customer: { select: { id: true, name: true, phone: true } },
              items: {
                include: {
                  product: { include: PRODUCT_INCLUDE },
                  color: { select: { name: true } },
                },
              },
            },
            orderBy: [{ date: "desc" }, { number: "desc" }],
            take: limit,
          });

          return {
            returned: quotations.length,
            quotations: quotations.map((q) => ({
              id: q.id,
              number: `Q-${q.number}`,
              date: dateInputValue(q.date),
              status: q.status,
              customer: q.customer,
              notes: q.notes,
              discount: money(q.discountPaisa),
              total: money(docTotal(q)),
              convertedInvoiceId: q.invoiceId,
              items: q.items.map((it) => ({
                productId: it.productId,
                name: it.product ? productLabel(it.product, it.color?.name) : it.description ?? "Custom item",
                unit: it.unit,
                qtyMilli: it.qtyMilli,
                qtyFormatted: formatQtyUnit(it.qtyMilli, it.unit),
                rate: money(it.ratePaisa),
                lineTotal: money(lineTotal(it)),
                isSample: it.isSample,
                ...(showCosts ? { unitCost: money(it.unitCostPaisa) } : {}),
              })),
              printUrl: `${origin}/quotations/${q.id}/print`,
            })),
          };
        })
    );
  }

  // 21. list_purchase_orders
  if (can(actor.access, "purchaseOrders")) {
    server.registerTool(
      "list_purchase_orders",
      {
        title: "List purchase orders",
        description: "Lists vendor purchase orders (open, received, or cancelled) with line items, totals, and Print links.",
        inputSchema: z.strictObject({
          status: z.enum(["OPEN", "RECEIVED", "CANCELLED"]).optional(),
          supplierId: idSchema.optional(),
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          limit: limitSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "purchaseOrders");
          assertDateOrder(args.from, args.to);
          const limit = args.limit ?? 25;

          if (args.supplierId) {
            const exists = await prisma.supplier.findUnique({ where: { id: args.supplierId }, select: { id: true } });
            if (!exists) throw new McpToolError("Supplier not found.");
          }

          const orders = await prisma.purchaseOrder.findMany({
            where: {
              ...(args.status ? { status: args.status } : {}),
              ...(args.supplierId ? { supplierId: args.supplierId } : {}),
              ...(args.from || args.to
                ? {
                    date: {
                      ...(args.from ? { gte: dayStart(args.from) } : {}),
                      ...(args.to ? { lte: dayEnd(args.to) } : {}),
                    },
                  }
                : {}),
            },
            include: {
              supplier: { select: { id: true, name: true } },
              items: { orderBy: { position: "asc" } },
            },
            orderBy: [{ date: "desc" }, { number: "desc" }],
            take: limit,
          });

          return {
            returned: orders.length,
            purchaseOrders: orders.map((po) => {
              const totalPaisa = po.items.reduce((s, it) => s + lineAmount(it.qtyMilli, it.ratePaisa), 0);
              return {
                id: po.id,
                number: `PO-${po.number}`,
                date: dateInputValue(po.date),
                status: po.status,
                vendorName: po.vendorName,
                vendorPhone: po.vendorPhone,
                supplier: po.supplier,
                receivedPurchaseId: po.purchaseId,
                notes: po.notes,
                total: money(totalPaisa),
                items: po.items.map((it) => ({
                  description: it.description,
                  unit: it.unit,
                  qtyMilli: it.qtyMilli,
                  qtyFormatted: formatQtyUnit(it.qtyMilli, it.unit),
                  rate: money(it.ratePaisa),
                  lineTotal: money(lineAmount(it.qtyMilli, it.ratePaisa)),
                  productId: it.productId,
                })),
                printUrl: `${origin}/purchase-orders/${po.id}/print`,
              };
            }),
          };
        })
    );
  }
}
