import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { prisma } from "@/lib/prisma";
import { can, type Permission } from "@/lib/permissions";
import { getBusinessSettings } from "@/lib/settings";
import { booksClosedThrough } from "@/lib/period";
import { getExpenseHeads } from "@/lib/expense-heads";
import { getAccountBalances, getAccountOptions } from "@/lib/money-accounts";
import { listBrands, listCategories, listColors, listLocations, listUnits, PRODUCT_INCLUDE } from "@/lib/products";
import { getLocationStockMap, getStockMap } from "@/lib/stock";
import { colorsOf } from "@/lib/variants";
import { locStockKey } from "@/lib/locations";
import { productDetails, productLabel, productSearchText } from "@/lib/product-label";
import { formatQtyUnit } from "@/lib/qty";
import { docTotal, getCustomerLedgers, getLaterPaidByInvoice, lineTotal, PAYMENTS_WITH_CHEQUE, sumPaid } from "@/lib/receivables";
import { getSupplierBalances } from "@/lib/suppliers";
import { dayEnd, dayStart, dateInputValue } from "@/lib/dates";
import { formatPKR } from "@/lib/money";
import { waLink } from "@/lib/whatsapp";
import type { McpActor } from "@/lib/mcp/oauth";
import {
  aggregateByProductLocation,
  assertAnyPerm,
  assertDateOrder,
  assertPerm,
  canSeeCosts,
  dateSchema,
  docNumberSchema,
  idSchema,
  limitSchema,
  McpToolError,
  money,
  querySchema,
  READ_ONLY_ANNOTATIONS,
  runTool,
} from "@/lib/mcp/helpers";

const MONEY_PERMS: readonly Permission[] = [
  "cashBank",
  "billing",
  "customers",
  "suppliers",
  "expenses",
  "cheques",
  "purchases",
];

export function registerLookupTools(server: McpServer, actor: McpActor, origin: string) {
  const showCosts = canSeeCosts(actor);
  const canMoneyOptions = MONEY_PERMS.some((p) => can(actor.access, p));

  // 1. get_shop_context
  server.registerTool(
    "get_shop_context",
    {
      title: "Get shop context",
      description:
        "Returns shop identity, timezone, books-closed date, caller permissions, and reference lists (locations, categories, brands, colors, units, money accounts, expense heads) scoped to the caller's permissions.",
      inputSchema: z.strictObject({}),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    () =>
      runTool(async () => {
        const canCatalog =
          can(actor.access, "products") ||
          can(actor.access, "categories") ||
          can(actor.access, "billing") ||
          can(actor.access, "quotations") ||
          can(actor.access, "purchases");
        const canAccounts = can(actor.access, "cashBank");
        const canExpenses = can(actor.access, "expenses");

        const [
          settings,
          closedThrough,
          locations,
          categories,
          brands,
          colors,
          units,
          accountBalances,
          accountOptions,
          expenseHeads,
        ] = await Promise.all([
          getBusinessSettings(),
          booksClosedThrough(),
          canCatalog ? listLocations() : Promise.resolve([]),
          canCatalog ? listCategories() : Promise.resolve([]),
          canCatalog ? listBrands() : Promise.resolve([]),
          canCatalog ? listColors() : Promise.resolve([]),
          canCatalog ? listUnits() : Promise.resolve([]),
          canAccounts ? getAccountBalances() : Promise.resolve([]),
          !canAccounts && canMoneyOptions ? getAccountOptions() : Promise.resolve([]),
          canExpenses ? getExpenseHeads() : Promise.resolve([]),
        ]);

        return {
          shop: {
            name: settings.name,
            tagline: settings.tagline,
            address: settings.address,
            phone: settings.phone,
            email: settings.email,
            timezone: "Asia/Karachi",
            currency: "PKR",
            booksClosedThrough: closedThrough ? dateInputValue(closedThrough) : null,
          },
          caller: {
            name: actor.name,
            username: actor.username,
            role: actor.role,
            permissions: actor.role === "OWNER" ? ["ALL_OWNER"] : actor.access.permissions,
          },
          ...(canCatalog
            ? {
                locations,
                categories: categories.map((c) => ({
                  id: c.id,
                  name: c.name,
                  unit: c.unit,
                })),
                brands,
                colors,
                units,
              }
            : {}),
          ...(canAccounts
            ? {
                moneyAccounts: accountBalances
                  .filter((a) => a.active || a.balancePaisa !== 0)
                  .map((a) => ({
                    id: a.id,
                    name: a.name,
                    kind: a.kind,
                    detail: a.detail,
                    active: a.active,
                    isMain: a.isMain,
                    balance: money(a.balancePaisa),
                  })),
              }
            : canMoneyOptions
              ? {
                  moneyAccounts: accountOptions.map((a) => ({
                    id: a.id,
                    name: a.name,
                    kind: a.kind,
                  })),
                }
              : {}),
          ...(canExpenses ? { expenseHeads } : {}),
        };
      })
  );

  // 2. search_products
  if (can(actor.access, "products")) {
    server.registerTool(
      "search_products",
      {
        title: "Search products and stock",
        description:
          "Search shop products by name, code, brand, model, size, or specification. Returns total stock, per-color stock, and per-location stock. Cost prices are included only if the caller has cost access.",
        inputSchema: z.strictObject({
          query: querySchema.optional(),
          categoryId: idSchema.optional(),
          brandId: idSchema.optional(),
          colorId: idSchema.optional(),
          includeInactive: z.boolean().optional(),
          limit: limitSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "products");
          const limit = args.limit ?? 25;

          if (args.categoryId) {
            const exists = await prisma.category.findUnique({ where: { id: args.categoryId }, select: { id: true } });
            if (!exists) throw new McpToolError("Category not found.");
          }
          if (args.brandId) {
            const exists = await prisma.brand.findUnique({ where: { id: args.brandId }, select: { id: true } });
            if (!exists) throw new McpToolError("Brand not found.");
          }
          if (args.colorId) {
            const exists = await prisma.color.findUnique({ where: { id: args.colorId }, select: { id: true } });
            if (!exists) throw new McpToolError("Color not found.");
          }

          const [allProducts, locations] = await Promise.all([
            prisma.product.findMany({
              where: {
                ...(args.includeInactive ? {} : { active: true }),
                ...(args.categoryId ? { categoryId: args.categoryId } : {}),
                ...(args.brandId ? { brandId: args.brandId } : {}),
                ...(args.colorId ? { colors: { some: { colorId: args.colorId } } } : {}),
              },
              include: PRODUCT_INCLUDE,
              orderBy: [{ name: "asc" }, { code: "asc" }],
            }),
            listLocations(),
          ]);

          const q = args.query?.toLowerCase() ?? "";
          const filtered = q
            ? allProducts.filter((p) => {
                const text = productSearchText({
                  ...p,
                  colors: colorsOf(p),
                });
                return text.includes(q);
              })
            : allProducts;

          const slice = filtered.slice(0, limit);
          const ids = slice.map((p) => p.id);
          const [stockMap, locStockMap] = await Promise.all([
            ids.length ? getStockMap(ids) : Promise.resolve(new Map<string, number>()),
            ids.length ? getLocationStockMap(ids) : Promise.resolve(new Map<string, number>()),
          ]);
          const byProdLoc = aggregateByProductLocation(locStockMap);

          return {
            totalMatched: filtered.length,
            returned: slice.length,
            products: slice.map((p) => {
              const unit = p.category?.unit?.short ?? "pcs";
              const totalStockMilli = stockMap.get(p.id) ?? 0;
              const pColors = colorsOf(p);
              // Sum ALL movements in each location (incl. uncolored/removed colors), matching products/page.tsx.
              const byLocation = locations.map((loc) => {
                const qtyMilli = byProdLoc.get(`${p.id}|${loc.id}`) ?? 0;
                return {
                  locationId: loc.id,
                  locationName: loc.name,
                  qtyMilli,
                  formatted: formatQtyUnit(qtyMilli, unit),
                };
              });
              const byColor = pColors.map((c) => {
                const qtyMilli = locations.reduce(
                  (s, loc) => s + (locStockMap.get(locStockKey(p.id, c.id, loc.id)) ?? 0),
                  0
                );
                return {
                  colorId: c.id,
                  colorName: c.name,
                  qtyMilli,
                  formatted: formatQtyUnit(qtyMilli, unit),
                };
              });

              return {
                id: p.id,
                code: p.code,
                name: p.name,
                label: productLabel(p),
                details: productDetails(p),
                brand: p.brand?.name ?? null,
                model: p.model,
                size: p.size,
                variant: p.variant,
                specification: p.specification,
                categoryId: p.categoryId,
                unit,
                active: p.active,
                minStockMilli: p.minStockMilli,
                minStockFormatted: formatQtyUnit(p.minStockMilli, unit),
                totalStockMilli,
                totalStockFormatted: formatQtyUnit(totalStockMilli, unit),
                isLowStock: totalStockMilli <= p.minStockMilli,
                byColor,
                byLocation,
                ...(showCosts ? { latestCost: money(p.latestCostPaisa) } : {}),
              };
            }),
          };
        })
    );
  }

  // 3. search_customers
  if (can(actor.access, "customers")) {
    server.registerTool(
      "search_customers",
      {
        title: "Search customers and balances",
        description:
          "Search customers by name or phone and return their exact current udhaar/receivable balance, credit limit, and account summary.",
        inputSchema: z.strictObject({
          query: querySchema.optional(),
          includeInactive: z.boolean().optional(),
          onlyOwing: z.boolean().optional(),
          limit: limitSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "customers");
          const limit = args.limit ?? 25;
          const q = args.query?.toLowerCase() ?? "";

          const customers = await prisma.customer.findMany({
            where: {
              ...(args.includeInactive ? {} : { active: true }),
            },
            orderBy: [{ isCashCustomer: "asc" }, { name: "asc" }],
          });

          const matched = q
            ? customers.filter(
                (c) =>
                  c.name.toLowerCase().includes(q) || (c.phone ? c.phone.toLowerCase().includes(q) : false)
              )
            : customers;

          const ledgers = await getCustomerLedgers(matched.map((c) => c.id));
          let rows = matched.map((c) => {
            const l = ledgers.get(c.id);
            const balancePaisa = l?.balancePaisa ?? c.openingBalancePaisa;
            return {
              id: c.id,
              name: c.name,
              phone: c.phone,
              active: c.active,
              isCashCustomer: c.isCashCustomer,
              creditLimit: money(c.creditLimitPaisa),
              overCreditLimit: c.creditLimitPaisa > 0 && balancePaisa > c.creditLimitPaisa,
              openingBalance: money(l?.openingPaisa ?? c.openingBalancePaisa),
              charged: money(l?.chargedPaisa ?? 0),
              paid: money(l?.paidPaisa ?? 0),
              credited: money(l?.creditedPaisa ?? 0),
              balance: money(balancePaisa),
              statementUrl: `${origin}/customers/${c.id}`,
            };
          });

          if (args.onlyOwing) {
            rows = rows.filter((r) => r.balance.paisa > 0);
          }

          return {
            totalMatched: rows.length,
            returned: Math.min(rows.length, limit),
            customers: rows.slice(0, limit),
          };
        })
    );
  }

  // 4. get_customer_last_prices
  if (can(actor.access, "billing") || can(actor.access, "quotations")) {
    server.registerTool(
      "get_customer_last_prices",
      {
        title: "Get customer's last sold rates",
        description:
          "Returns the last billed unit rate remembered for a customer across products (optionally filtered to specific product IDs).",
        inputSchema: z.strictObject({
          customerId: idSchema,
          productIds: z.array(idSchema).max(50).optional(),
          limit: limitSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertAnyPerm(actor, ["billing", "quotations"]);
          const limit = args.limit ?? 50;
          const customer = await prisma.customer.findUnique({
            where: { id: args.customerId },
            select: { id: true, name: true },
          });
          if (!customer) throw new McpToolError("Customer not found.");

          const prices = await prisma.customerProductPrice.findMany({
            where: {
              customerId: customer.id,
              ...(args.productIds?.length ? { productId: { in: args.productIds } } : {}),
            },
            include: {
              product: { include: PRODUCT_INCLUDE },
            },
            orderBy: { updatedAt: "desc" },
            take: limit,
          });

          return {
            customer,
            count: prices.length,
            lastPrices: prices.map((r) => ({
              productId: r.productId,
              code: r.product.code,
              label: productLabel(r.product),
              unit: r.product.category?.unit?.short ?? "pcs",
              lastRate: money(r.lastRatePaisa),
              updatedAt: r.updatedAt.toISOString(),
            })),
          };
        })
    );
  }

  // 5. search_suppliers
  if (can(actor.access, "suppliers")) {
    server.registerTool(
      "search_suppliers",
      {
        title: "Search suppliers and payables",
        description: "Search suppliers by name or phone and return what the shop currently owes each supplier.",
        inputSchema: z.strictObject({
          query: querySchema.optional(),
          includeInactive: z.boolean().optional(),
          onlyOwing: z.boolean().optional(),
          limit: limitSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "suppliers");
          const limit = args.limit ?? 25;
          const q = args.query?.toLowerCase() ?? "";

          const [suppliers, balances] = await Promise.all([
            prisma.supplier.findMany({
              where: args.includeInactive ? {} : { active: true },
              orderBy: { name: "asc" },
            }),
            getSupplierBalances(),
          ]);

          let rows = suppliers
            .filter(
              (s) =>
                !q ||
                s.name.toLowerCase().includes(q) ||
                (s.phone ? s.phone.toLowerCase().includes(q) : false)
            )
            .map((s) => {
              const payablePaisa = balances.get(s.id) ?? 0;
              return {
                id: s.id,
                name: s.name,
                phone: s.phone,
                notes: s.notes,
                active: s.active,
                payable: money(payablePaisa),
                statementUrl: `${origin}/suppliers/${s.id}`,
              };
            });

          if (args.onlyOwing) {
            rows = rows.filter((r) => r.payable.paisa > 0);
          }

          return {
            totalMatched: rows.length,
            returned: Math.min(rows.length, limit),
            suppliers: rows.slice(0, limit),
          };
        })
    );
  }

  // 6. list_money_accounts
  if (canMoneyOptions) {
    server.registerTool(
      "list_money_accounts",
      {
        title: "List Cash, Bank, and Wallet accounts",
        description:
          "Lists shop Cash, Bank, and mobile wallet accounts. Account balances, details, and hidden accounts are included only if the caller has Cash & Bank permission.",
        inputSchema: z.strictObject({
          includeInactive: z.boolean().optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertAnyPerm(actor, MONEY_PERMS);
          const canCash = can(actor.access, "cashBank");

          if (!canCash) {
            if (args.includeInactive) {
              throw new McpToolError("Permission denied: viewing inactive accounts requires Cash & Bank permission.");
            }
            const opts = await getAccountOptions();
            return {
              count: opts.length,
              accounts: opts.map((a) => ({
                id: a.id,
                name: a.name,
                kind: a.kind,
              })),
            };
          }

          const accounts = await getAccountBalances();
          const listed = args.includeInactive ? accounts : accounts.filter((a) => a.active || a.balancePaisa !== 0);
          // Totals sum across all accounts (including hidden with non-zero balance), matching Cash & Bank & Dashboard.
          const totalCashPaisa = accounts
            .filter((a) => a.kind === "CASH")
            .reduce((s, a) => s + a.balancePaisa, 0);
          const totalBankPaisa = accounts
            .filter((a) => a.kind === "BANK")
            .reduce((s, a) => s + a.balancePaisa, 0);

          return {
            count: listed.length,
            totals: {
              cash: money(totalCashPaisa),
              bank: money(totalBankPaisa),
              combined: money(totalCashPaisa + totalBankPaisa),
            },
            accounts: listed.map((a) => ({
              id: a.id,
              name: a.name,
              kind: a.kind,
              detail: a.detail,
              active: a.active,
              isMain: a.isMain,
              balance: money(a.balancePaisa),
            })),
          };
        })
    );
  }

  // 7. list_invoices
  if (can(actor.access, "billing")) {
    server.registerTool(
      "list_invoices",
      {
        title: "List sales invoices / bills",
        description:
          "Search and filter sales bills by customer, date range, status, bill number, or old paper bill number. Returns exact bill totals, paid amounts, and remaining balance.",
        inputSchema: z.strictObject({
          query: querySchema.optional(),
          customerId: idSchema.optional(),
          status: z.enum(["ACTIVE", "VOIDED", "RECORD"]).optional(),
          from: dateSchema.optional(),
          to: dateSchema.optional(),
          limit: limitSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "billing");
          assertDateOrder(args.from, args.to);
          const limit = args.limit ?? 25;

          if (args.customerId) {
            const exists = await prisma.customer.findUnique({ where: { id: args.customerId }, select: { id: true } });
            if (!exists) throw new McpToolError("Customer not found.");
          }

          const numMatch = args.query && /^#?(\d+)$/.exec(args.query);
          const billNum = numMatch ? Number(numMatch[1]) : null;
          const safeBillNum = billNum !== null && billNum <= 2_147_483_647 ? billNum : null;

          const invoices = await prisma.invoice.findMany({
            where: {
              ...(args.customerId ? { customerId: args.customerId } : {}),
              ...(args.status ? { status: args.status } : {}),
              ...(args.from || args.to
                ? {
                    date: {
                      ...(args.from ? { gte: dayStart(args.from) } : {}),
                      ...(args.to ? { lte: dayEnd(args.to) } : {}),
                    },
                  }
                : {}),
              ...(args.query
                ? {
                    OR: [
                      ...(safeBillNum !== null ? [{ number: safeBillNum }] : []),
                      { oldBillNo: { contains: args.query, mode: "insensitive" } },
                      { customer: { name: { contains: args.query, mode: "insensitive" } } },
                    ],
                  }
                : {}),
            },
            include: {
              customer: { select: { id: true, name: true, isCashCustomer: true } },
              items: { select: { ratePaisa: true, qtyMilli: true, isSample: true } },
              payments: PAYMENTS_WITH_CHEQUE,
            },
            orderBy: [{ date: "desc" }, { number: "desc" }],
            take: limit,
          });

          const laterPaid = await getLaterPaidByInvoice(invoices.map((i) => i.customerId));

          return {
            returned: invoices.length,
            invoices: invoices.map((inv) => {
              const totalPaisa = docTotal(inv);
              const paidAtBillingPaisa = sumPaid(inv.payments);
              const paidLaterPaisa = laterPaid.get(inv.id) ?? 0;
              const owingPaisa =
                inv.status === "VOIDED" || inv.status === "RECORD"
                  ? 0
                  : Math.max(0, totalPaisa - paidAtBillingPaisa - paidLaterPaisa);
              return {
                id: inv.id,
                number: inv.number,
                date: dateInputValue(inv.date),
                status: inv.status,
                method: inv.method,
                isOld: inv.isOld,
                oldBillNo: inv.oldBillNo,
                customer: inv.customer,
                itemCount: inv.items.length,
                discount: money(inv.discountPaisa),
                total: money(totalPaisa),
                paidAtBilling: money(paidAtBillingPaisa),
                paidLater: money(paidLaterPaisa),
                owing: money(owingPaisa),
                printUrl: `${origin}/billing/${inv.id}/print`,
                challanUrl: `${origin}/billing/${inv.id}/challan`,
              };
            }),
          };
        })
    );
  }

  // 8. get_invoice_detail
  if (can(actor.access, "billing")) {
    server.registerTool(
      "get_invoice_detail",
      {
        title: "Get full invoice detail",
        description:
          "Returns every line item, discount, split payment, later payment allocation, exact total/owing amount, and Print / Challan / WhatsApp links for a single bill by ID or bill number.",
        inputSchema: z.strictObject({
          invoiceId: idSchema.optional(),
          number: docNumberSchema.optional(),
        }),
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertPerm(actor, "billing");
          if (!args.invoiceId && args.number === undefined) {
            throw new McpToolError("Provide either invoiceId or number.");
          }
          if (args.invoiceId && args.number !== undefined) {
            throw new McpToolError("Provide either invoiceId or number, not both.");
          }

          const inv = await prisma.invoice.findFirst({
            where: args.invoiceId ? { id: args.invoiceId } : { number: args.number },
            include: {
              customer: { select: { id: true, name: true, phone: true, isCashCustomer: true } },
              items: {
                include: {
                  product: { include: PRODUCT_INCLUDE },
                  color: { select: { id: true, name: true } },
                  location: { select: { id: true, name: true } },
                },
              },
              payments: {
                include: {
                  cheque: { select: { id: true, number: true, bank: true, status: true, chequeDate: true } },
                  account: { select: { id: true, name: true, kind: true } },
                },
              },
              allocations: {
                include: {
                  payment: {
                    select: {
                      id: true,
                      date: true,
                      method: true,
                      amountPaisa: true,
                      note: true,
                      reversedAt: true,
                      cheque: { select: { number: true, status: true } },
                    },
                  },
                },
              },
            },
          });

          if (!inv) throw new McpToolError("Invoice not found.");

          const [laterPaidMap, settings] = await Promise.all([
            getLaterPaidByInvoice([inv.customerId]),
            getBusinessSettings(),
          ]);

          const totalPaisa = docTotal(inv);
          const subtotalPaisa = totalPaisa + inv.discountPaisa;
          const paidAtBillingPaisa = sumPaid(inv.payments);
          const paidLaterPaisa = laterPaidMap.get(inv.id) ?? 0;
          const owingPaisa =
            inv.status === "VOIDED" || inv.status === "RECORD"
              ? 0
              : Math.max(0, totalPaisa - paidAtBillingPaisa - paidLaterPaisa);

          const statusSuffix =
            inv.status === "VOIDED"
              ? " (VOIDED)"
              : inv.status === "RECORD"
                ? " (Record only)"
                : owingPaisa > 0
                  ? `, Balance due ${formatPKR(owingPaisa)}`
                  : " (Paid)";
          const waText = `${settings.name} — Bill #${inv.number} (${dateInputValue(inv.date)}): Total ${formatPKR(totalPaisa)}${statusSuffix}.`;

          return {
            id: inv.id,
            number: inv.number,
            date: dateInputValue(inv.date),
            status: inv.status,
            method: inv.method,
            isOld: inv.isOld,
            oldBillNo: inv.oldBillNo,
            notes: inv.notes,
            voidedAt: inv.voidedAt ? inv.voidedAt.toISOString() : null,
            voidReason: inv.voidReason,
            customer: inv.customer,
            subtotal: money(subtotalPaisa),
            discount: money(inv.discountPaisa),
            discountBps: inv.discountBps,
            total: money(totalPaisa),
            paidAtBilling: money(paidAtBillingPaisa),
            paidLater: money(paidLaterPaisa),
            owing: money(owingPaisa),
            items: inv.items.map((it) => {
              const linePaisa = lineTotal(it);
              return {
                id: it.id,
                productId: it.productId,
                code: it.product?.code ?? null,
                name: it.product ? productLabel(it.product, it.color?.name) : it.description ?? "Custom item",
                isCustom: it.productId === null,
                isSample: it.isSample,
                unit: it.unit,
                color: it.color?.name ?? null,
                location: it.location.name,
                qtyMilli: it.qtyMilli,
                qtyFormatted: formatQtyUnit(it.qtyMilli, it.unit),
                rate: money(it.ratePaisa),
                lineTotal: money(linePaisa),
                ...(showCosts ? { unitCost: money(it.unitCostPaisa) } : {}),
              };
            }),
            paymentsAtBilling: inv.payments.map((p) => ({
              id: p.id,
              method: p.method,
              amount: money(p.amountPaisa),
              account: p.account ? { id: p.account.id, name: p.account.name, kind: p.account.kind } : null,
              cheque: p.cheque
                ? {
                    number: p.cheque.number,
                    bank: p.cheque.bank,
                    status: p.cheque.status,
                    chequeDate: dateInputValue(p.cheque.chequeDate),
                  }
                : null,
            })),
            paymentAllocations: inv.allocations.map((a) => ({
              paymentId: a.paymentId,
              amountAllocated: money(a.amountPaisa),
              paymentDate: dateInputValue(a.payment.date),
              method: a.payment.method,
              reversed: a.payment.reversedAt !== null,
              chequeStatus: a.payment.cheque?.status ?? null,
              note: a.payment.note,
            })),
            links: {
              printUrl: `${origin}/billing/${inv.id}/print`,
              challanUrl: `${origin}/billing/${inv.id}/challan`,
              whatsappUrl: waLink(inv.customer.phone, waText),
            },
          };
        })
    );
  }
}
