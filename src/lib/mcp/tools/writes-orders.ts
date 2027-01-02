import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { prisma } from "@/lib/prisma";
import { can } from "@/lib/permissions";
import { audit } from "@/lib/audit";
import { formatPKR, rupeesToPaisa } from "@/lib/money";
import { dateFromInput, dateInputValue } from "@/lib/dates";
import { closedPeriodError } from "@/lib/period";
import { voidBlocker } from "@/lib/billing-effects";
import { MissingMoneyAccountError, pickMoneyAccountId, requireMoneyAccountId } from "@/lib/money-accounts";
import { belowCostNames, billTotal, buildLines, discountFor } from "@/lib/bill-lines";
import { outsideCostTotal } from "@/lib/outside-cost";
import { cashSaleError, shortStockError } from "@/lib/bill-rules";
import { getCustomerBalance } from "@/lib/receivables";
import { getLocationStockMap, getStockAtLocation } from "@/lib/stock";
import { colorsOf, lineColorError, stockKey } from "@/lib/variants";
import { locStockKey, SHOP_LOCATION_ID } from "@/lib/locations";
import { PRODUCT_INCLUDE, unitsById } from "@/lib/products";
import { productLabel } from "@/lib/product-label";
import { formatQtyUnit, lineAmount, PIECE, qtyError, toMilli, unitOf } from "@/lib/qty";
import { allocateLandedCost } from "@/lib/purchasing";
import { poLabel } from "@/lib/purchase-orders";
import { returnBillError, returnQtyProblem, returnableColors, settleAgainstBill, walkInCreditError } from "@/lib/returns";
import { sameText } from "@/lib/same-text";
import { getBusinessSettings } from "@/lib/settings";
import { waLink } from "@/lib/whatsapp";
import { createCustomer } from "@/app/(app)/customers/actions";
import { createSupplier } from "@/app/(app)/suppliers/actions";
import { createProduct } from "@/app/(app)/products/actions";
import { saveQuotation } from "@/app/(app)/quotations/actions";
import { createInvoice, voidInvoice } from "@/app/(app)/billing/actions";
import { docTotal, lineTotal, PAYMENTS_WITH_CHEQUE, sumPaid } from "@/lib/receivables";
import { createPurchase } from "@/app/(app)/purchases/actions";
import { savePurchaseOrder } from "@/app/(app)/purchase-orders/actions";
import { createReturn } from "@/app/(app)/returns/actions";
import { saveTransfer } from "@/app/(app)/transfers/actions";
import { runWithMcpActor } from "@/lib/mcp/context";
import { checkIdempotentReplay, runIdempotentWrite } from "@/lib/mcp/idempotency";
import { buildPreviewUrl, formatVisualCard } from "@/lib/mcp/preview-card";
import { hasScope, MCP_SCOPE_WRITE, type McpActor } from "@/lib/mcp/oauth";
import {
  assertPerm,
  canSeeCosts,
  dateSchema,
  idSchema,
  McpToolError,
  money,
  runTool,
} from "@/lib/mcp/helpers";
import {
  amountRsSchema,
  assertInt4,
  assertWriteScope,
  idempotencyKeySchema,
  nonNegativeAmountRsSchema,
  nonNegativeQtySchema,
  qtySchema,
  requireIdempotencyKey,
  WRITE_ANNOTATIONS,
} from "@/lib/mcp/write-helpers";

/** The name of a line's color, so two colors of one product don't look the same. */
const colorNameOf = (p: Parameters<typeof colorsOf>[0], colorId?: string | null) =>
  colorId ? colorsOf(p).find((c) => c.id === colorId)?.name : undefined;

const saleLineInputSchema = z.strictObject({
  productId: idSchema.optional(),
  description: z.string().trim().min(1).max(120).optional(),
  unitId: idSchema.optional(),
  colorId: idSchema.optional(),
  qty: qtySchema,
  rateRs: nonNegativeAmountRsSchema.default(0),
  costRs: nonNegativeAmountRsSchema.optional(),
  isSample: z.boolean().default(false),
});

const billPaymentInputSchema = z.strictObject({
  method: z.enum(["CASH", "CHEQUE", "ONLINE"]),
  amountRs: amountRsSchema,
  accountId: idSchema.optional(),
  chequeNumber: z.string().trim().min(1).max(40).optional(),
  chequeBank: z.string().trim().min(1).max(80).optional(),
  chequeDate: dateSchema.optional(),
});

const quotePaymentInputSchema = z.strictObject({
  method: z.enum(["CASH", "CHEQUE", "ONLINE"]),
  amountRs: amountRsSchema,
  chequeNumber: z.string().trim().min(1).max(40).optional(),
  chequeBank: z.string().trim().min(1).max(80).optional(),
  chequeDate: dateSchema.optional(),
});

export function registerOrderAndCatalogWriteTools(server: McpServer, actor: McpActor, origin: string) {
  if (!hasScope(actor, MCP_SCOPE_WRITE)) return;
  const showCosts = canSeeCosts(actor);

  // 1. create_customer (via src/app/(app)/customers/actions.ts -> createCustomer)
  if (can(actor.access, "customerEdit")) {
    server.registerTool(
      "create_customer",
      {
        title: "Create a new customer",
        description:
          "Two-step guided entry: ALWAYS call with mode='preview' first, check for duplicate names, confirm with the user, then call with mode='commit' and a unique idempotencyKey. Opening udhaar and credit limit are OWNER-only.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          name: z.string().trim().min(1, "Customer name is required").max(100),
          phone: z.string().trim().max(40).optional(),
          openingBalanceRs: nonNegativeAmountRsSchema.optional(),
          creditLimitRs: nonNegativeAmountRsSchema.optional(),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "customerEdit");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "create_customer",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          if (actor.role !== "OWNER" && ((args.openingBalanceRs ?? 0) > 0 || (args.creditLimitRs ?? 0) > 0)) {
            throw new McpToolError("Only the shop owner can set opening udhaar balance or credit limit.");
          }

          const existing = await prisma.customer.findMany({
            where: { name: sameText(args.name) },
            select: { id: true, name: true, phone: true, active: true },
            take: 5,
          });
          const warnings = existing.length
            ? [`A customer with a similar name already exists: ${existing.map((c) => c.name).join(", ")}.`]
            : [];

          const summary = {
            name: args.name,
            phone: args.phone || null,
            openingBalance: money(rupeesToPaisa(args.openingBalanceRs ?? 0)),
            creditLimit: money(rupeesToPaisa(args.creditLimitRs ?? 0)),
          };

          if (args.mode === "preview") {
            const doc = {
              kind: "CUSTOMER" as const,
              title: "New Customer Card",
              partyLabel: "Customer Name",
              partyName: args.name,
              fields: [
                ...(summary.phone ? [{ label: "Phone", value: summary.phone }] : []),
                { label: "Opening Balance", value: summary.openingBalance.formatted },
                { label: "Credit Limit", value: summary.creditLimit.formatted },
              ],
              warnings,
              mode: "preview" as const,
              actorName: actor.name,
            };
            return {
              mode: "preview",
              readyToCommit: true,
              warnings,
              summary,
              verificationUrl: buildPreviewUrl(origin, doc),
              visualCard: formatVisualCard(doc),
              nextStep: "Show the visualCard and verificationUrl to the user for confirmation, then call create_customer with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "create_customer",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const fd = new FormData();
              fd.set("name", args.name);
              if (args.phone) fd.set("phone", args.phone);
              if (args.openingBalanceRs !== undefined) fd.set("openingBalanceRs", String(args.openingBalanceRs));
              if (args.creditLimitRs !== undefined) fd.set("creditLimitRs", String(args.creditLimitRs));

              const res = await runWithMcpActor(actor, () => createCustomer(fd));
              if (!res.ok) throw new McpToolError(res.error ?? "Could not create customer.");
              markCommitted(res.id ? { entityType: "Customer", entityId: res.id } : undefined);

              await audit(
                { id: actor.id, username: actor.username },
                "MCP_CUSTOMER_CREATE",
                "Customer",
                null,
                `[MCP] Created customer ${args.name}`
              );

              return {
                mode: "commit",
                committed: true,
                summary,
                links: { customersUrl: `${origin}/customers` },
              };
            },
          });
        })
    );
  }

  // 2. create_supplier (via src/app/(app)/suppliers/actions.ts -> createSupplier)
  if (can(actor.access, "supplierEdit")) {
    server.registerTool(
      "create_supplier",
      {
        title: "Create a new supplier",
        description:
          "Two-step guided entry: ALWAYS call with mode='preview' first, check for duplicates, confirm with the user, then call with mode='commit' and a unique idempotencyKey.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          name: z.string().trim().min(1, "Supplier name is required").max(100),
          phone: z.string().trim().max(40).optional(),
          notes: z.string().trim().max(200).optional(),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "supplierEdit");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "create_supplier",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          const existing = await prisma.supplier.findMany({
            where: { name: sameText(args.name) },
            select: { id: true, name: true },
            take: 5,
          });
          const warnings = existing.length
            ? [`A supplier with a similar name already exists: ${existing.map((s) => s.name).join(", ")}.`]
            : [];

          const summary = {
            name: args.name,
            phone: args.phone || null,
            notes: args.notes || null,
          };

          if (args.mode === "preview") {
            const doc = {
              kind: "SUPPLIER" as const,
              title: "New Supplier Card",
              partyLabel: "Supplier Name",
              partyName: args.name,
              fields: [
                ...(summary.phone ? [{ label: "Phone", value: summary.phone }] : []),
                ...(summary.notes ? [{ label: "Notes", value: summary.notes }] : []),
              ],
              warnings,
              mode: "preview" as const,
              actorName: actor.name,
            };
            return {
              mode: "preview",
              readyToCommit: true,
              warnings,
              summary,
              verificationUrl: buildPreviewUrl(origin, doc),
              visualCard: formatVisualCard(doc),
              nextStep: "Show the visualCard and verificationUrl to the user for confirmation, then call create_supplier with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "create_supplier",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const fd = new FormData();
              fd.set("name", args.name);
              if (args.phone) fd.set("phone", args.phone);
              if (args.notes) fd.set("notes", args.notes);

              const res = await runWithMcpActor(actor, () => createSupplier(fd));
              if (!res.ok) throw new McpToolError(res.error ?? "Could not create supplier.");
              markCommitted(res.id ? { entityType: "Supplier", entityId: res.id } : undefined);

              await audit(
                { id: actor.id, username: actor.username },
                "MCP_SUPPLIER_CREATE",
                "Supplier",
                null,
                `[MCP] Created supplier ${args.name}`
              );

              return {
                mode: "commit",
                committed: true,
                summary,
                links: { suppliersUrl: `${origin}/suppliers` },
              };
            },
          });
        })
    );
  }

  // 3. create_product (via src/app/(app)/products/actions.ts -> createProduct)
  if (can(actor.access, "productEdit")) {
    server.registerTool(
      "create_product",
      {
        title: "Create a new catalog product",
        description:
          "Two-step guided entry: ALWAYS call with mode='preview' first, show resolved category/unit/brand/colors, then commit with a unique idempotencyKey. Opening stock stays 0 (enter stock via purchases or the Products page).",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          categoryId: idSchema,
          brandId: idSchema.optional(),
          model: z.string().trim().max(60).optional(),
          size: z.string().trim().max(60).optional(),
          variant: z.string().trim().max(80).optional(),
          specification: z.string().trim().max(200).optional(),
          minStock: nonNegativeQtySchema.optional(),
          initialCostRs: nonNegativeAmountRsSchema.optional(),
          colorIds: z.array(idSchema).max(30).optional(),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "productEdit");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "create_product",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          if (!showCosts && (args.initialCostRs ?? 0) > 0) {
            throw new McpToolError("Permission denied: setting initialCostRs requires cost access.");
          }

          const category = await prisma.category.findUnique({
            where: { id: args.categoryId },
            include: { unit: true },
          });
          if (!category) throw new McpToolError("Category not found. Call get_shop_context for valid categories.");

          const brand = args.brandId
            ? await prisma.brand.findUnique({ where: { id: args.brandId }, select: { id: true, name: true } })
            : null;
          if (args.brandId && !brand) throw new McpToolError("Brand not found.");

          const uniqueColorIds = [...new Set(args.colorIds ?? [])];
          const colors = uniqueColorIds.length
            ? await prisma.color.findMany({ where: { id: { in: uniqueColorIds } }, select: { id: true, name: true } })
            : [];
          if (colors.length !== uniqueColorIds.length) {
            throw new McpToolError("One or more colorIds were not found.");
          }

          const minStockMilli = args.minStock !== undefined ? toMilli(args.minStock) : 0;
          const minErr = qtyError(minStockMilli, category.unit, { allowZero: true });
          if (minErr) throw new McpToolError(`minStock: ${minErr}`);

          const cleanOpt = (v?: string) => (v && v.trim() ? v.trim() : null);
          const sameOrBlank = (v: string | null) => (v ? sameText(v) : null);
          const twin = await prisma.product.findFirst({
            where: {
              active: true,
              categoryId: category.id,
              brandId: brand?.id ?? null,
              model: sameOrBlank(cleanOpt(args.model)),
              size: sameOrBlank(cleanOpt(args.size)),
              variant: sameOrBlank(cleanOpt(args.variant)),
            },
            select: { code: true },
          });
          if (twin) {
            throw new McpToolError(
              `A product with the same category, brand, model, size, and variant already exists (${twin.code}).`
            );
          }

          const label = productLabel({
            name: category.name,
            brand: brand ? { name: brand.name } : null,
            model: cleanOpt(args.model),
            size: cleanOpt(args.size),
            variant: cleanOpt(args.variant),
          });

          const summary = {
            label,
            category: { id: category.id, name: category.name, unit: category.unit.short },
            brand: brand ? { id: brand.id, name: brand.name } : null,
            model: cleanOpt(args.model),
            size: cleanOpt(args.size),
            variant: cleanOpt(args.variant),
            specification: cleanOpt(args.specification),
            minStockFormatted: formatQtyUnit(minStockMilli, category.unit.short),
            colors: colors.map((c) => c.name),
            ...(showCosts ? { initialCost: money(rupeesToPaisa(args.initialCostRs ?? 0)) } : {}),
          };

          if (args.mode === "preview") {
            const doc = {
              kind: "PRODUCT" as const,
              title: "New Product Card",
              partyLabel: "Product",
              partyName: label,
              fields: [
                { label: "Category", value: `${category.name} (${category.unit.short})` },
                ...(summary.brand ? [{ label: "Brand", value: summary.brand.name }] : []),
                ...(summary.model ? [{ label: "Model", value: summary.model }] : []),
                { label: "Min Stock", value: summary.minStockFormatted },
                ...(summary.colors.length > 0 ? [{ label: "Colors", value: summary.colors.join(", ") }] : []),
                ...(showCosts && summary.initialCost ? [{ label: "Initial Cost", value: summary.initialCost.formatted }] : []),
              ],
              mode: "preview" as const,
              actorName: actor.name,
            };
            return {
              mode: "preview",
              readyToCommit: true,
              warnings: [],
              summary,
              verificationUrl: buildPreviewUrl(origin, doc),
              visualCard: formatVisualCard(doc),
              nextStep: "Show the visualCard and verificationUrl to the user for confirmation, then call create_product with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "create_product",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const fd = new FormData();
              fd.set("categoryId", category.id);
              if (brand) fd.set("brandId", brand.id);
              if (args.model) fd.set("model", args.model);
              if (args.size) fd.set("size", args.size);
              if (args.variant) fd.set("variant", args.variant);
              if (args.specification) fd.set("specification", args.specification);
              if (args.minStock !== undefined) fd.set("minStock", String(args.minStock));
              if (showCosts && args.initialCostRs !== undefined) fd.set("initialCostRs", String(args.initialCostRs));
              for (const cid of uniqueColorIds) fd.append("colorIds", cid);

              const res = await runWithMcpActor(actor, () => createProduct(fd));
              if (!res.ok) throw new McpToolError(res.error ?? "Could not create product.");
              markCommitted(res.id ? { entityType: "Product", entityId: res.id } : undefined);

              await audit(
                { id: actor.id, username: actor.username },
                "MCP_PRODUCT_CREATE",
                "Product",
                null,
                `[MCP] Created product ${label}`
              );

              return {
                mode: "commit",
                committed: true,
                summary,
                links: { productsUrl: `${origin}/products` },
              };
            },
          });
        })
    );
  }

  // 4. create_quotation (via src/app/(app)/quotations/actions.ts -> saveQuotation)
  if (can(actor.access, "quotations")) {
    server.registerTool(
      "create_quotation",
      {
        title: "Create a customer quotation (price offer)",
        description:
          "Creates a quotation without touching stock, money, or customer balance. ALWAYS call with mode='preview' first, confirm items/rates/discount with the user, then call with mode='commit' and a unique idempotencyKey.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          customerId: idSchema,
          date: dateSchema.optional(),
          notes: z.string().trim().max(300).optional(),
          discountRs: nonNegativeAmountRsSchema.default(0),
          confirmBelowCost: z.boolean().default(false),
          items: z.array(saleLineInputSchema).min(1, "Add at least one line").max(100),
          payments: z.array(quotePaymentInputSchema).max(10).default([]),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "quotations");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "create_quotation",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          if (!showCosts && args.items.some((i) => i.costRs !== undefined)) {
            throw new McpToolError("Permission denied: specifying custom line costRs requires cost access.");
          }

          const customer = await prisma.customer.findUnique({
            where: { id: args.customerId },
            select: { id: true, name: true },
          });
          if (!customer) throw new McpToolError("Customer not found.");

          const built = await buildLines(args.items);
          if ("error" in built) throw new McpToolError(built.error);
          const { lines } = built;

          const linesTotal = billTotal(lines);
          const disc = discountFor(linesTotal, args.discountRs);
          if ("error" in disc) throw new McpToolError(disc.error);
          const totalPaisa = linesTotal - disc.paisa;
          const paymentTotalPaisa = args.payments.reduce((s, p) => s + rupeesToPaisa(p.amountRs), 0);
          if (paymentTotalPaisa > totalPaisa) {
            throw new McpToolError("Payment terms exceed the quotation total.");
          }

          const below = belowCostNames(lines);
          const warnings: string[] = [];
          if (below.length > 0) {
            warnings.push(`Sold below cost on: ${below.join(", ")}. Pass confirmBelowCost: true on commit if approved.`);
          }

          const summary = {
            customer,
            date: args.date ?? dateInputValue(new Date()),
            subtotal: money(linesTotal),
            discount: money(disc.paisa),
            total: money(totalPaisa),
            itemCount: lines.length,
            items: lines.map((l) => ({
              name: l.name,
              qtyFormatted: formatQtyUnit(l.qtyMilli, l.unit),
              rate: money(l.ratePaisa),
              lineTotal: money(l.isSample ? 0 : lineAmount(l.qtyMilli, l.ratePaisa)),
              isSample: l.isSample,
            })),
            paymentTermsTotal: money(paymentTotalPaisa),
            notes: args.notes || null,
          };

          if (args.mode === "preview") {
            const doc = {
              kind: "QUOTATION" as const,
              title: "Quotation Preview",
              partyLabel: "Customer",
              partyName: customer.name,
              date: summary.date,
              fields: summary.notes ? [{ label: "Notes", value: summary.notes }] : [],
              lines: summary.items.map((it) => ({
                name: it.name,
                qty: it.qtyFormatted,
                rate: it.rate.formatted,
                amount: it.lineTotal.formatted,
                note: it.isSample ? "Sample" : undefined,
              })),
              totals: [
                { label: "Subtotal", value: summary.subtotal.formatted },
                ...(disc.paisa > 0 ? [{ label: "Discount", value: `− ${summary.discount.formatted}` }] : []),
                { label: "Total", value: summary.total.formatted },
              ],
              warnings,
              mode: "preview" as const,
              actorName: actor.name,
            };
            return {
              mode: "preview",
              readyToCommit: true,
              requiresConfirmBelowCost: below.length > 0,
              warnings,
              summary,
              verificationUrl: buildPreviewUrl(origin, doc),
              visualCard: formatVisualCard(doc),
              nextStep: "Show the visualCard and verificationUrl to the user for confirmation, then call create_quotation with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "create_quotation",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const res = await runWithMcpActor(actor, () =>
                saveQuotation({
                  customerId: customer.id,
                  date: args.date,
                  notes: args.notes,
                  discountRs: args.discountRs,
                  confirmBelowCost: args.confirmBelowCost,
                  items: args.items,
                  payments: args.payments,
                })
              );
              if (!res.ok) {
                if (res.belowCost?.length) {
                  throw new McpToolError(
                    `Below-cost warning on: ${res.belowCost.join(", ")}. Confirm with the user and retry with confirmBelowCost: true.`
                  );
                }
                throw new McpToolError(res.error ?? "Could not create quotation.");
              }
              markCommitted({ entityType: "Quotation", entityId: res.quotationId });

              await audit(
                { id: actor.id, username: actor.username },
                "MCP_QUOTATION_CREATE",
                "Quotation",
                res.quotationId,
                `[MCP] Created quotation Q-${res.number} (${customer.name}) — ${formatPKR(totalPaisa)}`
              );

              return {
                mode: "commit",
                committed: true,
                quotationId: res.quotationId,
                number: `Q-${res.number}`,
                summary,
                links: {
                  printUrl: `${origin}/quotations/${res.quotationId}/print`,
                  quotationsUrl: `${origin}/quotations`,
                },
              };
            },
          });
        })
    );
  }

  // 5. create_invoice (via src/app/(app)/billing/actions.ts -> createInvoice)
  if (can(actor.access, "billMake")) {
    server.registerTool(
      "create_invoice",
      {
        title: "Create a sales bill / invoice",
        description:
          "Creates a real sales bill, deducts stock, and records split payments / udhaar via the app's own createInvoice Server Action. ALWAYS call with mode='preview' first, check stock/below-cost/credit-limit warnings with the user, then commit with a unique idempotencyKey.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          customerId: idSchema,
          date: dateSchema.optional(),
          notes: z.string().trim().max(300).optional(),
          quotationId: idSchema.optional(),
          locationId: idSchema.optional(),
          discountRs: nonNegativeAmountRsSchema.default(0),
          confirmBelowCost: z.boolean().default(false),
          confirmShortStock: z.boolean().default(false),
          shortStockReason: z.string().trim().max(200).optional(),
          confirmOverLimit: z.boolean().default(false),
          confirmQuoteCustomer: z.boolean().default(false),
          items: z.array(saleLineInputSchema).min(1, "Add at least one line").max(100),
          payments: z.array(billPaymentInputSchema).max(10).default([]),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "billMake");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "create_invoice",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          if (!showCosts && args.items.some((i) => i.costRs !== undefined)) {
            throw new McpToolError("Permission denied: specifying custom line costRs requires cost access.");
          }

          const customer = await prisma.customer.findUnique({
            where: { id: args.customerId },
            select: { id: true, name: true, phone: true, isCashCustomer: true, creditLimitPaisa: true },
          });
          if (!customer) throw new McpToolError("Customer not found.");

          const location = await prisma.location.findUnique({
            where: { id: args.locationId || SHOP_LOCATION_ID },
            select: { id: true, name: true },
          });
          if (!location) throw new McpToolError("Stock location not found.");

          let quoteWarning: string | null = null;
          if (args.quotationId) {
            const q = await prisma.quotation.findUnique({
              where: { id: args.quotationId },
              select: { id: true, number: true, status: true, customerId: true, customer: { select: { name: true } } },
            });
            if (!q) throw new McpToolError("Quotation not found.");
            if (q.customerId !== customer.id) {
              quoteWarning = `Quotation Q-${q.number} was made for ${q.customer.name}, but this bill is for ${customer.name}.`;
            }
            if (q.status !== "OPEN") throw new McpToolError(`Quotation Q-${q.number} is already ${q.status.toLowerCase()}.`);
          }

          const billDate = dateFromInput(args.date) ?? new Date();
          const closed = await closedPeriodError(billDate, "A bill");
          if (closed) throw new McpToolError(closed);

          const built = await buildLines(args.items);
          if ("error" in built) throw new McpToolError(built.error);
          const { lines } = built;

          const linesTotal = billTotal(lines);
          const disc = discountFor(linesTotal, args.discountRs);
          if ("error" in disc) throw new McpToolError(disc.error);
          const totalPaisa = linesTotal - disc.paisa;

          // Validate payment accounts & cheque fields and resolve display details for preview
          const resolvedPayments: {
            method: "CASH" | "BANK" | "ONLINE" | "CHEQUE";
            amount: ReturnType<typeof money>;
            account: { id: string; name: string; kind: string } | null;
            cheque: { number: string; bank: string; date: string | null } | null;
          }[] = [];
          for (const p of args.payments) {
            if (p.method === "CHEQUE") {
              if (p.accountId) {
                throw new McpToolError("Do not specify accountId for CHEQUE payments; money enters a bank account only when the cheque is deposited.");
              }
              if (!p.chequeNumber || !p.chequeBank) {
                throw new McpToolError("chequeNumber and chequeBank are required for CHEQUE payments.");
              }
              resolvedPayments.push({
                method: "CHEQUE",
                amount: money(rupeesToPaisa(p.amountRs)),
                account: null,
                cheque: { number: p.chequeNumber, bank: p.chequeBank, date: p.chequeDate ?? null },
              });
            } else {
              let resolvedId: string;
              try {
                resolvedId = await pickMoneyAccountId(prisma, p.method === "CASH" ? "CASH" : "BANK", p.accountId ?? null);
              } catch (e) {
                if (e instanceof MissingMoneyAccountError) throw new McpToolError(e.message);
                throw e;
              }
              const acct = await prisma.moneyAccount.findUnique({
                where: { id: resolvedId },
                select: { id: true, name: true, kind: true },
              });
              resolvedPayments.push({
                method: p.method,
                amount: money(rupeesToPaisa(p.amountRs)),
                account: acct,
                cheque: null,
              });
            }
          }

          const paidPaisa = args.payments.reduce((s, p) => s + rupeesToPaisa(p.amountRs), 0);
          if (paidPaisa > totalPaisa) {
            throw new McpToolError(`Payments (${formatPKR(paidPaisa)}) exceed bill total (${formatPKR(totalPaisa)}).`);
          }
          const udhaarPaisa = totalPaisa - paidPaisa;
          const cashErr = cashSaleError(customer.isCashCustomer, udhaarPaisa);
          if (cashErr) throw new McpToolError(cashErr);

          // Check short stock at location
          const needed = new Map<string, { productId: string; colorId: string | null; name: string; unit: string; qty: number }>();
          const productIds = new Set<string>();
          for (const l of lines) {
            if (!l.productId) continue;
            productIds.add(l.productId);
            const sk = stockKey(l.productId, l.colorId);
            const prev = needed.get(sk);
            needed.set(sk, { productId: l.productId, colorId: l.colorId, name: l.name, unit: l.unit, qty: (prev?.qty ?? 0) + l.qtyMilli });
          }
          const shortWarnings: string[] = [];
          if (productIds.size > 0) {
            const here = await getStockAtLocation(location.id, [...productIds]);
            for (const [sk, n] of needed) {
              const avail = here.byColor.get(sk) ?? 0;
              if (n.qty > avail) {
                shortWarnings.push(
                  `${n.name}: requested ${formatQtyUnit(n.qty, n.unit)}, only ${formatQtyUnit(avail, n.unit)} in ${location.name}.`
                );
              }
            }
          }
          const shortRuleErr = shortStockError(
            { confirmShortStock: args.confirmShortStock, shortStockReason: args.shortStockReason },
            actor.role
          );
          if (shortRuleErr) throw new McpToolError(shortRuleErr);

          const below = belowCostNames(lines);
          const warnings: string[] = [];
          if (quoteWarning) warnings.push(`${quoteWarning} Requires confirmQuoteCustomer: true on commit.`);
          if (shortWarnings.length > 0) {
            warnings.push(
              ...shortWarnings,
              actor.role === "OWNER"
                ? "Short stock requires confirmShortStock: true and shortStockReason on commit (owner only)."
                : "Short stock cannot be overridden by staff."
            );
          }
          if (below.length > 0) {
            warnings.push(`Below-cost warning on: ${below.join(", ")}. Requires confirmBelowCost: true on commit.`);
          }

          let overLimitWarning: string | null = null;
          if (!customer.isCashCustomer && customer.creditLimitPaisa > 0 && udhaarPaisa > 0) {
            const curBal = await getCustomerBalance(customer.id);
            const afterBal = curBal + udhaarPaisa;
            if (afterBal > customer.creditLimitPaisa) {
              overLimitWarning = `${customer.name}'s balance would reach ${formatPKR(afterBal)}, above their ${formatPKR(customer.creditLimitPaisa)} credit limit.`;
              warnings.push(`${overLimitWarning} Requires confirmOverLimit: true on commit.`);
            }
          }

          const summary = {
            customer: { id: customer.id, name: customer.name, isCashCustomer: customer.isCashCustomer },
            location,
            date: args.date ?? dateInputValue(billDate),
            subtotal: money(linesTotal),
            discount: money(disc.paisa),
            total: money(totalPaisa),
            paidAtBilling: money(paidPaisa),
            onUdhaar: money(udhaarPaisa),
            payments: resolvedPayments,
            items: lines.map((l) => ({
              name: l.name,
              qtyFormatted: formatQtyUnit(l.qtyMilli, l.unit),
              rate: money(l.ratePaisa),
              lineTotal: money(l.isSample ? 0 : lineAmount(l.qtyMilli, l.ratePaisa)),
              isSample: l.isSample,
            })),
            notes: args.notes || null,
          };

          if (args.mode === "preview") {
            const doc = {
              kind: "INVOICE" as const,
              title: "Sales Invoice / Bill",
              subtitle: `From location: ${location.name}`,
              partyLabel: "Customer",
              partyName: customer.name,
              date: summary.date,
              fields: [
                ...(summary.payments.map((p, i) => ({
                  label: `Payment ${i + 1} (${p.method})`,
                  value: `${p.amount.formatted}${p.account ? ` → ${p.account.name}` : p.cheque ? ` #${p.cheque.number} (${p.cheque.bank})` : ""}`,
                }))),
                ...(summary.notes ? [{ label: "Notes", value: summary.notes }] : []),
              ],
              lines: summary.items.map((it) => ({
                name: it.name,
                qty: it.qtyFormatted,
                rate: it.rate.formatted,
                amount: it.lineTotal.formatted,
                note: it.isSample ? "Sample" : undefined,
              })),
              totals: [
                { label: "Subtotal", value: summary.subtotal.formatted },
                ...(disc.paisa > 0 ? [{ label: "Discount", value: `− ${summary.discount.formatted}` }] : []),
                { label: "Bill Total", value: summary.total.formatted },
                { label: "Paid Now", value: summary.paidAtBilling.formatted },
                { label: "On Udhaar", value: summary.onUdhaar.formatted },
              ],
              warnings,
              mode: "preview" as const,
              actorName: actor.name,
            };
            return {
              mode: "preview",
              readyToCommit: shortWarnings.length === 0 || actor.role === "OWNER",
              requiresConfirmBelowCost: below.length > 0,
              requiresConfirmShortStock: shortWarnings.length > 0,
              requiresConfirmOverLimit: Boolean(overLimitWarning),
              requiresConfirmQuoteCustomer: Boolean(quoteWarning),
              warnings,
              summary,
              verificationUrl: buildPreviewUrl(origin, doc),
              visualCard: formatVisualCard(doc),
              nextStep: "Show the visualCard, verificationUrl, and any warnings to the user for confirmation, then call create_invoice with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "create_invoice",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const res = await runWithMcpActor(actor, () =>
                createInvoice({
                  customerId: customer.id,
                  date: args.date,
                  notes: args.notes,
                  quotationId: args.quotationId,
                  locationId: location.id,
                  discountRs: args.discountRs,
                  confirmBelowCost: args.confirmBelowCost,
                  confirmShortStock: args.confirmShortStock,
                  shortStockReason: args.shortStockReason,
                  confirmOverLimit: args.confirmOverLimit,
                  confirmQuoteCustomer: args.confirmQuoteCustomer,
                  payments: args.payments,
                  items: args.items,
                  isOld: false,
                  recordOnly: false,
                })
              );
              if (!res.ok) {
                if (res.belowCost?.length) {
                  throw new McpToolError(
                    `Below-cost warning on: ${res.belowCost.join(", ")}. Confirm with the user and retry with confirmBelowCost: true.`
                  );
                }
                if (res.shortStock?.length) {
                  throw new McpToolError(
                    `Short stock on: ${res.shortStock.map((s) => `${s.name} (avail ${formatQtyUnit(s.available, s.unit)}, req ${formatQtyUnit(s.requested, s.unit)})`).join("; ")}.`
                  );
                }
                if (res.creditWarning) {
                  throw new McpToolError(`${res.creditWarning} Confirm with the user and retry with confirmOverLimit: true.`);
                }
                if (res.quoteWarning) {
                  throw new McpToolError(`${res.quoteWarning} Confirm with the user and retry with confirmQuoteCustomer: true.`);
                }
                throw new McpToolError(res.error ?? "Could not create invoice.");
              }
              markCommitted({ entityType: "Invoice", entityId: res.invoiceId });

              await audit(
                { id: actor.id, username: actor.username },
                "MCP_INVOICE_CREATE",
                "Invoice",
                res.invoiceId,
                `[MCP] Created Bill #${res.number} (${customer.name}) — ${formatPKR(totalPaisa)}`
              );

              let shopName = "Shop";
              try {
                shopName = (await getBusinessSettings()).name;
              } catch {
                // best-effort for WA link
              }
              const waText = `${shopName} — Bill #${res.number} (${summary.date}): Total ${formatPKR(totalPaisa)}${udhaarPaisa > 0 ? `, Balance due ${formatPKR(udhaarPaisa)}` : " (Paid)"}.`;

              return {
                mode: "commit",
                committed: true,
                invoiceId: res.invoiceId,
                number: res.number,
                summary,
                links: {
                  printUrl: `${origin}/billing/${res.invoiceId}/print`,
                  challanUrl: `${origin}/billing/${res.invoiceId}/challan`,
                  whatsappUrl: waLink(customer.phone, waText),
                },
              };
            },
          });
        })
    );
  }

  // 6. create_purchase (via src/app/(app)/purchases/actions.ts -> createPurchase)
  if (can(actor.access, "purchaseAdd")) {
    server.registerTool(
      "create_purchase",
      {
        title: "Record a supplier stock purchase",
        description:
          "Records a purchase (cash, bank, or on credit; optional import landed costs; optional PO receiving; optional noStock outside-sale) via the app's own createPurchase Server Action. ALWAYS call with mode='preview' first.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          supplierId: idSchema.optional(),
          isImport: z.boolean().default(false),
          paidBy: z.enum(["CASH", "BANK", "CREDIT"]).default("CASH"),
          paidFromAccountId: idSchema.optional(),
          purchaseOrderId: idSchema.optional(),
          freightRs: nonNegativeAmountRsSchema.default(0),
          dutyRs: nonNegativeAmountRsSchema.default(0),
          clearingRs: nonNegativeAmountRsSchema.default(0),
          transportRs: nonNegativeAmountRsSchema.default(0),
          notes: z.string().trim().max(300).optional(),
          locationId: idSchema.optional(),
          noStock: z.boolean().default(false),
          items: z
            .array(
              z.strictObject({
                productId: idSchema,
                qty: qtySchema,
                colorId: idSchema.optional(),
                unitCostRs: nonNegativeAmountRsSchema,
              })
            )
            .min(1, "Add at least one line")
            .max(100),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "purchaseAdd");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "create_purchase",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          if (args.paidBy === "CREDIT" && !args.supplierId) {
            throw new McpToolError("supplierId is required when paidBy is CREDIT.");
          }
          if (args.paidBy === "CREDIT" && args.paidFromAccountId) {
            throw new McpToolError("Do not pass paidFromAccountId when paidBy is CREDIT.");
          }

          const supplier = args.supplierId
            ? await prisma.supplier.findUnique({ where: { id: args.supplierId }, select: { id: true, name: true } })
            : null;
          if (args.supplierId && !supplier) throw new McpToolError("Supplier not found.");

          const location = await prisma.location.findUnique({
            where: { id: args.locationId || SHOP_LOCATION_ID },
            select: { id: true, name: true },
          });
          if (!location) throw new McpToolError("Stock location not found.");

          let po: { id: string; number: number; status: string } | null = null;
          if (args.purchaseOrderId) {
            po = await prisma.purchaseOrder.findUnique({
              where: { id: args.purchaseOrderId },
              select: { id: true, number: true, status: true },
            });
            if (!po) throw new McpToolError("Purchase order not found.");
            if (po.status !== "OPEN") throw new McpToolError(`${poLabel(po.number)} is already ${po.status.toLowerCase()}.`);
          }

          let paidFromAccount: { id: string; name: string; kind: string } | null = null;
          if (args.paidBy === "CASH" || args.paidBy === "BANK") {
            try {
              const acctId = await pickMoneyAccountId(prisma, args.paidBy, args.paidFromAccountId ?? null);
              paidFromAccount = await prisma.moneyAccount.findUnique({
                where: { id: acctId },
                select: { id: true, name: true, kind: true },
              });
            } catch (e) {
              if (e instanceof MissingMoneyAccountError) throw new McpToolError(e.message);
              throw e;
            }
          }

          const closed = await closedPeriodError(new Date(), "A purchase");
          if (closed) throw new McpToolError(closed);

          const products = await prisma.product.findMany({
            where: { id: { in: args.items.map((i) => i.productId) } },
            include: PRODUCT_INCLUDE,
          });
          const byId = new Map(products.map((p) => [p.id, p]));
          for (const it of args.items) {
            const p = byId.get(it.productId);
            if (!p) throw new McpToolError(`Product "${it.productId}" not found.`);
            const unit = unitOf(p);
            const qe = qtyError(toMilli(it.qty), unit);
            if (qe) throw new McpToolError(`${productLabel(p)}: ${qe}`);
            const ce = lineColorError(productLabel(p), colorsOf(p).map((c) => c.id), it.colorId || null);
            if (ce) throw new McpToolError(ce);
          }

          const extrasPaisa =
            rupeesToPaisa(args.freightRs) +
            rupeesToPaisa(args.dutyRs) +
            rupeesToPaisa(args.clearingRs) +
            rupeesToPaisa(args.transportRs);
          assertInt4(extrasPaisa, "Combined landed extras");
          const { lines: computed, totalValuePaisa } = allocateLandedCost(
            args.items.map((it) => ({
              productId: it.productId,
              qtyMilli: toMilli(it.qty),
              colorId: it.colorId || null,
              supplierUnitCostPaisa: rupeesToPaisa(it.unitCostRs),
            })),
            extrasPaisa
          );
          assertInt4(totalValuePaisa, "Purchase goods total");
          const totalCostPaisa = totalValuePaisa + extrasPaisa;
          const paidOnSpotPaisa = args.paidBy === "CREDIT" ? 0 : totalCostPaisa;
          if (args.paidBy !== "CREDIT") {
            assertInt4(paidOnSpotPaisa, "Purchase cash/bank outflow (goods + landed extras)");
          }
          for (const c of computed) {
            assertInt4(c.landedUnitCostPaisa, "Allocated landed unit cost");
          }

          const resolvedNotes = args.notes || (po ? `From ${poLabel(po.number)}` : null);
          const summary = {
            supplier,
            location: args.noStock ? null : location,
            noStock: args.noStock,
            isImport: args.isImport,
            paidBy: args.paidBy,
            paidFromAccount,
            purchaseOrder: po ? poLabel(po.number) : null,
            goodsValue: money(totalValuePaisa),
            landedExtras: money(extrasPaisa),
            totalCost: money(totalCostPaisa),
            totalValue: money(totalValuePaisa),
            cashBankOutflow: args.paidBy === "CREDIT" ? null : money(paidOnSpotPaisa),
            supplierCharge: args.paidBy === "CREDIT" ? money(totalValuePaisa) : null,
            items: computed.map((c) => {
              const p = byId.get(c.productId)!;
              const u = unitOf(p).short;
              return {
                productId: c.productId,
                label: productLabel(p, colorNameOf(p, c.colorId)),
                qtyFormatted: formatQtyUnit(c.qtyMilli, u),
                supplierUnitCost: money(c.supplierUnitCostPaisa),
                lineTotal: money(c.lineValuePaisa),
                landedUnitCost: money(c.landedUnitCostPaisa),
              };
            }),
            notes: resolvedNotes,
          };

          if (args.mode === "preview") {
            const doc = {
              kind: "PURCHASE" as const,
              title: "Purchase Voucher",
              subtitle: summary.noStock ? "No stock added (outside sale)" : `Receive into: ${location.name}`,
              partyLabel: "Supplier",
              partyName: supplier?.name ?? "Cash / No supplier",
              fields: [
                { label: "Paid By", value: args.paidBy },
                ...(paidFromAccount ? [{ label: "Paid From", value: paidFromAccount.name }] : []),
                ...(summary.purchaseOrder ? [{ label: "Linked PO", value: summary.purchaseOrder }] : []),
                ...(resolvedNotes ? [{ label: "Notes", value: resolvedNotes }] : []),
              ],
              lines: summary.items.map((it) => ({
                name: it.label,
                qty: it.qtyFormatted,
                rate: it.supplierUnitCost.formatted,
                amount: it.lineTotal.formatted,
                note: extrasPaisa > 0 ? `landed ${it.landedUnitCost.formatted} each` : undefined,
              })),
              totals: [
                { label: "Goods Value", value: summary.goodsValue.formatted },
                ...(extrasPaisa > 0 ? [{ label: "Landed Extras", value: summary.landedExtras.formatted }] : []),
                { label: "Total Cost", value: summary.totalCost.formatted },
              ],
              mode: "preview" as const,
              actorName: actor.name,
            };
            return {
              mode: "preview",
              readyToCommit: true,
              warnings: [],
              summary,
              verificationUrl: buildPreviewUrl(origin, doc),
              visualCard: formatVisualCard(doc),
              nextStep: "Show the visualCard and verificationUrl to the user for confirmation, then call create_purchase with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "create_purchase",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const res = await runWithMcpActor(actor, () =>
                createPurchase({
                  supplierId: args.supplierId,
                  isImport: args.isImport,
                  paidBy: args.paidBy,
                  paidFromAccountId: paidFromAccount?.id,
                  purchaseOrderId: args.purchaseOrderId,
                  freightRs: args.freightRs,
                  dutyRs: args.dutyRs,
                  clearingRs: args.clearingRs,
                  transportRs: args.transportRs,
                  notes: args.notes,
                  locationId: location.id,
                  noStock: args.noStock,
                  items: args.items,
                })
              );
              if (!res.ok || !res.purchaseId) {
                throw new McpToolError(res.error ?? "Could not record purchase.");
              }
              markCommitted({ entityType: "Purchase", entityId: res.purchaseId });

              await audit(
                { id: actor.id, username: actor.username },
                "MCP_PURCHASE_CREATE",
                "Purchase",
                res.purchaseId,
                `[MCP] Recorded purchase (${computed.length} line(s), ${formatPKR(args.paidBy === "CREDIT" ? totalValuePaisa : paidOnSpotPaisa)}, ${args.paidBy.toLowerCase()})`
              );

              return {
                mode: "commit",
                committed: true,
                purchaseId: res.purchaseId,
                summary,
                links: {
                  purchaseUrl: `${origin}/purchases/${res.purchaseId}`,
                  purchasesUrl: `${origin}/purchases`,
                },
              };
            },
          });
        })
    );
  }

  // 7. create_purchase_order (via src/app/(app)/purchase-orders/actions.ts -> savePurchaseOrder)
  if (can(actor.access, "purchaseOrders")) {
    server.registerTool(
      "create_purchase_order",
      {
        title: "Create a vendor purchase order",
        description:
          "Creates a purchase order slip (no stock or money moves until received). ALWAYS call with mode='preview' first, confirm with the user, then commit with a unique idempotencyKey.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          date: dateSchema.optional(),
          supplierId: idSchema.optional(),
          vendorName: z.string().trim().min(1, "Vendor name is required").max(100),
          vendorContact: z.string().trim().max(80).optional(),
          vendorPhone: z.string().trim().max(40).optional(),
          vendorAddress: z.string().trim().max(200).optional(),
          notes: z.string().trim().max(300).optional(),
          lines: z
            .array(
              z.strictObject({
                description: z.string().trim().min(1, "Line item description is required").max(120),
                unit: z.string().trim().min(1).max(20).default("pcs"),
                qty: qtySchema,
                rateRs: nonNegativeAmountRsSchema,
                productId: idSchema.optional(),
                colorId: idSchema.optional(),
              })
            )
            .min(1, "Add at least one line")
            .max(100),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "purchaseOrders");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "create_purchase_order",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          if (args.supplierId) {
            const sup = await prisma.supplier.findUnique({ where: { id: args.supplierId }, select: { id: true } });
            if (!sup) throw new McpToolError("Supplier not found.");
          }

          const prodIds = [...new Set(args.lines.map((l) => l.productId).filter((x): x is string => Boolean(x)))];
          const colorNames = new Map<string, string>();
          if (prodIds.length > 0) {
            const prods = await prisma.product.findMany({
              where: { id: { in: prodIds } },
              select: { id: true, name: true, colors: { select: { colorId: true, color: { select: { name: true } } } } },
            });
            for (const p of prods) for (const c of p.colors) colorNames.set(c.colorId, c.color.name);
            const byId = new Map(prods.map((p) => [p.id, p]));
            for (const l of args.lines) {
              if (!l.productId) continue;
              const p = byId.get(l.productId);
              if (!p) throw new McpToolError(`Product "${l.productId}" not found.`);
              if (l.colorId && !p.colors.some((c) => c.colorId === l.colorId)) {
                throw new McpToolError(`${p.name}: colorId is not one of its colors.`);
              }
            }
          }

          const totalPaisa = args.lines.reduce((s, l) => s + lineAmount(toMilli(l.qty), rupeesToPaisa(l.rateRs)), 0);
          const summary = {
            date: args.date ?? dateInputValue(new Date()),
            vendorName: args.vendorName,
            vendorPhone: args.vendorPhone || null,
            supplierId: args.supplierId || null,
            total: money(totalPaisa),
            lines: args.lines.map((l) => ({
              description: l.description,
              color: (l.productId && l.colorId && colorNames.get(l.colorId)) || null,
              qtyFormatted: formatQtyUnit(toMilli(l.qty), l.unit),
              rate: money(rupeesToPaisa(l.rateRs)),
              lineTotal: money(lineAmount(toMilli(l.qty), rupeesToPaisa(l.rateRs))),
            })),
            notes: args.notes || null,
          };

          if (args.mode === "preview") {
            const doc = {
              kind: "PURCHASE_ORDER" as const,
              title: "Purchase Order Preview",
              partyLabel: "Vendor",
              partyName: summary.vendorName,
              date: summary.date,
              fields: [
                ...(summary.vendorPhone ? [{ label: "Phone", value: summary.vendorPhone }] : []),
                ...(summary.notes ? [{ label: "Notes", value: summary.notes }] : []),
              ],
              lines: summary.lines.map((l) => ({
                name: l.description,
                qty: l.qtyFormatted,
                rate: l.rate.formatted,
                amount: l.lineTotal.formatted,
                note: l.color ?? undefined,
              })),
              totals: [{ label: "Order Total", value: summary.total.formatted }],
              mode: "preview" as const,
              actorName: actor.name,
            };
            return {
              mode: "preview",
              readyToCommit: true,
              warnings: [],
              summary,
              verificationUrl: buildPreviewUrl(origin, doc),
              visualCard: formatVisualCard(doc),
              nextStep: "Show the visualCard and verificationUrl to the user for confirmation, then call create_purchase_order with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "create_purchase_order",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const res = await runWithMcpActor(actor, () =>
                savePurchaseOrder({
                  date: args.date,
                  supplierId: args.supplierId,
                  vendorName: args.vendorName,
                  vendorContact: args.vendorContact,
                  vendorPhone: args.vendorPhone,
                  vendorAddress: args.vendorAddress,
                  notes: args.notes,
                  lines: args.lines,
                })
              );
              if (!res.ok) throw new McpToolError(res.error ?? "Could not create purchase order.");
              markCommitted({ entityType: "PurchaseOrder", entityId: res.id });

              await audit(
                { id: actor.id, username: actor.username },
                "MCP_PO_CREATE",
                "PurchaseOrder",
                res.id,
                `[MCP] Created ${poLabel(res.number)} to ${args.vendorName} — ${formatPKR(totalPaisa)}`
              );

              return {
                mode: "commit",
                committed: true,
                purchaseOrderId: res.id,
                number: poLabel(res.number),
                summary,
                links: {
                  printUrl: `${origin}/purchase-orders/${res.id}/print`,
                  purchaseOrdersUrl: `${origin}/purchase-orders`,
                },
              };
            },
          });
        })
    );
  }

  // 8. create_return (via src/app/(app)/returns/actions.ts -> createReturn)
  if (can(actor.access, "returns")) {
    server.registerTool(
      "create_return",
      {
        title: "Record a customer sales return / credit note",
        description:
          "Restocks returned goods and settles money as account credit or cash refund via the app's own createReturn Server Action. Against a bill (invoiceId), goods returned at the rate the bill charged are credited to the paisa, so a line may be split into two rates a paisa apart. ALWAYS call with mode='preview' first.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          customerId: idSchema,
          invoiceId: idSchema.optional(),
          refundMethod: z.enum(["CREDIT_TO_ACCOUNT", "CASH_REFUND"]).default("CREDIT_TO_ACCOUNT"),
          reason: z.string().trim().max(200).optional(),
          locationId: idSchema.optional(),
          items: z
            .array(
              z.strictObject({
                productId: idSchema.optional(),
                description: z.string().trim().min(1).max(120).optional(),
                unitId: idSchema.optional(),
                colorId: idSchema.optional(),
                qty: qtySchema,
                rateRs: nonNegativeAmountRsSchema.default(0),
                costRs: nonNegativeAmountRsSchema.optional(),
              })
            )
            .min(1, "Add at least one line")
            .max(100),
          confirmMoreThanSold: z.boolean().default(false),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "returns");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "create_return",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          if (!showCosts && args.items.some((i) => i.costRs !== undefined)) {
            throw new McpToolError("Permission denied: specifying custom line costRs requires cost access.");
          }

          const customer = await prisma.customer.findUnique({
            where: { id: args.customerId },
            select: { id: true, name: true, isCashCustomer: true },
          });
          if (!customer) throw new McpToolError("Customer not found.");

          const location = await prisma.location.findUnique({
            where: { id: args.locationId || SHOP_LOCATION_ID },
            select: { id: true, name: true },
          });
          if (!location) throw new McpToolError("Stock location not found.");

          const billErr = await returnBillError(prisma, customer.id, args.invoiceId);
          if (billErr) throw new McpToolError(billErr);

          const prodIds = args.items.map((i) => i.productId).filter((x): x is string => Boolean(x));
          const [products, customUnits] = await Promise.all([
            prisma.product.findMany({ where: { id: { in: prodIds } }, include: PRODUCT_INCLUDE }),
            unitsById(args.items.map((i) => i.unitId).filter((x): x is string => Boolean(x))),
          ]);
          const byId = new Map(products.map((p) => [p.id, p]));

          const colors = await returnableColors(prisma, args.invoiceId, prodIds);
          const typed: { productId: string | null; colorId: string | null; description: string | null; name: string; label: string; unit: string; qtyMilli: number; ratePaisa: number }[] = [];
          for (const it of args.items) {
            const qtyMilli = toMilli(it.qty);
            const ratePaisa = rupeesToPaisa(it.rateRs);
            if (it.productId) {
              const p = byId.get(it.productId);
              if (!p) throw new McpToolError(`Product "${it.productId}" not found.`);
              const u = unitOf(p);
              const qe = qtyError(qtyMilli, u);
              if (qe) throw new McpToolError(`${productLabel(p)}: ${qe}`);
              const mayBe = colors.get(p.id) ?? [];
              const ce = lineColorError(productLabel(p), mayBe.map((c) => c.id), it.colorId || null);
              if (ce) throw new McpToolError(ce);
              typed.push({
                productId: p.id, colorId: it.colorId ?? null, description: null,
                name: productLabel(p),
                label: productLabel(p, mayBe.find((c) => c.id === it.colorId)?.name),
                unit: u.short, qtyMilli, ratePaisa,
              });
            } else {
              if (!it.description) throw new McpToolError("Custom return line requires a description.");
              const u = (it.unitId && customUnits.get(it.unitId)) || PIECE;
              const qe = qtyError(qtyMilli, u);
              if (qe) throw new McpToolError(`${it.description}: ${qe}`);
              typed.push({
                productId: null, colorId: null, description: it.description,
                name: it.description, label: it.description, unit: u.short, qtyMilli, ratePaisa,
              });
            }
          }

          const typedPaisa = typed.reduce((s, l) => s + lineAmount(l.qtyMilli, l.ratePaisa), 0);
          const walkInError = walkInCreditError(customer.isCashCustomer, args.refundMethod, typedPaisa);
          if (walkInError) throw new McpToolError(walkInError);

          const tooMany = await returnQtyProblem(
            prisma,
            customer.id,
            args.invoiceId,
            typed
          );
          if (tooMany?.error) throw new McpToolError(tooMany.error);
          // The same lines and total the save will write.
          const settled = await settleAgainstBill(prisma, args.invoiceId, typed);
          if ("error" in settled) throw new McpToolError(settled.error);
          const totalPaisa = settled.totalPaisa;
          if (args.refundMethod === "CASH_REFUND" && totalPaisa > 0) {
            assertInt4(totalPaisa, "Cash refund total");
          }
          const previewItems = settled.lines.map((l) => ({
            name: l.label,
            qtyFormatted: formatQtyUnit(l.qtyMilli, l.unit),
            rate: money(l.ratePaisa),
            lineTotal: money(lineAmount(l.qtyMilli, l.ratePaisa)),
          }));

          let refundAccount: { id: string; name: string } | null = null;
          if (args.refundMethod === "CASH_REFUND" && totalPaisa > 0) {
            let cashAccountId: string;
            try {
              cashAccountId = await requireMoneyAccountId(prisma, "CASH");
            } catch (e) {
              if (e instanceof MissingMoneyAccountError) throw new McpToolError(e.message);
              throw e;
            }
            refundAccount = await prisma.moneyAccount.findUnique({
              where: { id: cashAccountId },
              select: { id: true, name: true },
            });
          }

          const summary = {
            customer: { id: customer.id, name: customer.name },
            invoiceId: args.invoiceId || null,
            location,
            refundMethod: args.refundMethod,
            refundAccount,
            reason: args.reason || null,
            total: money(totalPaisa),
            items: previewItems,
          };

          if (args.mode === "preview") {
            const doc = {
              kind: "RETURN" as const,
              title: "Customer Return / Credit Note",
              subtitle: `Back into: ${location.name}`,
              partyLabel: "Customer",
              partyName: customer.name,
              fields: [
                { label: "Refund Method", value: args.refundMethod },
                ...(refundAccount ? [{ label: "Refund Account", value: refundAccount.name }] : []),
                ...(summary.reason ? [{ label: "Reason", value: summary.reason }] : []),
              ],
              lines: previewItems.map((it) => ({
                name: it.name,
                qty: it.qtyFormatted,
                rate: it.rate.formatted,
                amount: it.lineTotal.formatted,
              })),
              totals: [{ label: "Total Return", value: summary.total.formatted }],
              mode: "preview" as const,
              actorName: actor.name,
            };
            return {
              mode: "preview",
              readyToCommit: true,
              warnings: tooMany?.warning ? [`${tooMany.warning} Pass confirmMoreThanSold: true on commit if the user approves.`] : [],
              summary,
              verificationUrl: buildPreviewUrl(origin, doc),
              visualCard: formatVisualCard(doc),
              nextStep: "Show the visualCard and verificationUrl to the user for confirmation, then call create_return with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "create_return",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const res = await runWithMcpActor(actor, () =>
                createReturn({
                  customerId: customer.id,
                  invoiceId: args.invoiceId,
                  refundMethod: args.refundMethod,
                  reason: args.reason,
                  locationId: location.id,
                  items: args.items,
                  confirmMoreThanSold: args.confirmMoreThanSold,
                })
              );
              if (!res.ok) {
                throw new McpToolError(
                  res.moreThanSold
                    ? `${res.moreThanSold} Confirm with the user and retry with confirmMoreThanSold: true.`
                    : (res.error ?? "Could not record return.")
                );
              }
              markCommitted({ entityType: "CreditNote", entityId: res.creditNoteId });

              await audit(
                { id: actor.id, username: actor.username },
                "MCP_RETURN_CREATE",
                "CreditNote",
                res.creditNoteId,
                `[MCP] Recorded return #${res.number} (${customer.name}) — ${formatPKR(totalPaisa)}`
              );

              return {
                mode: "commit",
                committed: true,
                creditNoteId: res.creditNoteId,
                number: res.number,
                summary,
                links: {
                  returnsUrl: `${origin}/returns`,
                  customerStatementUrl: `${origin}/customers/${customer.id}`,
                },
              };
            },
          });
        })
    );
  }

  // 9. create_stock_transfer (via src/app/(app)/transfers/actions.ts -> saveTransfer)
  if (can(actor.access, "transfers")) {
    server.registerTool(
      "create_stock_transfer",
      {
        title: "Transfer stock between locations",
        description:
          "Moves stock from one location to another (e.g. Warehouse -> Shop) via the app's own saveTransfer Server Action. ALWAYS call with mode='preview' first.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          fromLocationId: idSchema,
          toLocationId: idSchema,
          note: z.string().trim().max(200).optional(),
          items: z
            .array(
              z.strictObject({
                productId: idSchema,
                colorId: idSchema.optional(),
                qty: qtySchema,
              })
            )
            .min(1, "Add at least one product")
            .max(100),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "transfers");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "create_stock_transfer",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          if (args.fromLocationId === args.toLocationId) {
            throw new McpToolError("fromLocationId and toLocationId must be different locations.");
          }

          const [fromLoc, toLoc] = await Promise.all([
            prisma.location.findUnique({ where: { id: args.fromLocationId }, select: { id: true, name: true } }),
            prisma.location.findUnique({ where: { id: args.toLocationId }, select: { id: true, name: true } }),
          ]);
          if (!fromLoc) throw new McpToolError("Source location not found.");
          if (!toLoc) throw new McpToolError("Destination location not found.");

          const prodIds = [...new Set(args.items.map((i) => i.productId))];
          const [products, locStock] = await Promise.all([
            prisma.product.findMany({ where: { id: { in: prodIds }, active: true }, include: PRODUCT_INCLUDE }),
            getLocationStockMap(prodIds),
          ]);
          const byId = new Map(products.map((p) => [p.id, p]));

          // Aggregate requested qty per (productId, colorId) so duplicate lines can't bypass available stock.
          const reqByKey = new Map<string, number>();
          const previewItems: { label: string; qtyFormatted: string; availableAtSource: string }[] = [];
          for (const it of args.items) {
            const p = byId.get(it.productId);
            if (!p) throw new McpToolError(`Product "${it.productId}" not found.`);
            const u = unitOf(p);
            const qtyMilli = toMilli(it.qty);
            const qe = qtyError(qtyMilli, u);
            if (qe) throw new McpToolError(`${productLabel(p)}: ${qe}`);
            const colorId = it.colorId || null;
            const lk = locStockKey(p.id, colorId, fromLoc.id);
            const avail = locStock.get(lk) ?? 0;
            // Stock left in no color may be moved, as in createTransfer.
            const ce = colorId || avail <= 0 ? lineColorError(productLabel(p), colorsOf(p).map((c) => c.id), colorId) : null;
            if (ce) throw new McpToolError(ce);

            const cum = (reqByKey.get(lk) ?? 0) + qtyMilli;
            assertInt4(cum, `${productLabel(p)} transfer quantity`);
            reqByKey.set(lk, cum);
            if (cum > avail) {
              throw new McpToolError(
                `${productLabel(p)}: only ${formatQtyUnit(avail, u.short)} available in ${fromLoc.name}, cannot transfer ${formatQtyUnit(cum, u.short)}.`
              );
            }
            previewItems.push({
              label: productLabel(p, colorNameOf(p, colorId)),
              qtyFormatted: formatQtyUnit(qtyMilli, u.short),
              availableAtSource: formatQtyUnit(avail, u.short),
            });
          }

          const summary = {
            fromLocation: fromLoc,
            toLocation: toLoc,
            note: args.note || null,
            items: previewItems,
          };

          if (args.mode === "preview") {
            const doc = {
              kind: "TRANSFER" as const,
              title: "Stock Transfer Challan",
              subtitle: `${fromLoc.name} → ${toLoc.name}`,
              fields: summary.note ? [{ label: "Note", value: summary.note }] : [],
              lines: previewItems.map((it) => ({
                name: it.label,
                qty: it.qtyFormatted,
                note: `Available: ${it.availableAtSource}`,
              })),
              mode: "preview" as const,
              actorName: actor.name,
            };
            return {
              mode: "preview",
              readyToCommit: true,
              warnings: [],
              summary,
              verificationUrl: buildPreviewUrl(origin, doc),
              visualCard: formatVisualCard(doc),
              nextStep: "Show the visualCard and verificationUrl to the user for confirmation, then call create_stock_transfer with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "create_stock_transfer",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const res = await runWithMcpActor(actor, () =>
                saveTransfer({
                  fromLocationId: fromLoc.id,
                  toLocationId: toLoc.id,
                  note: args.note,
                  items: args.items,
                })
              );
              if (!res.ok) throw new McpToolError(res.error ?? "Could not transfer stock.");
              markCommitted({ entityType: "StockTransfer", entityId: res.id });

              await audit(
                { id: actor.id, username: actor.username },
                "MCP_STOCK_TRANSFER",
                "StockTransfer",
                res.id,
                `[MCP] Transferred ${args.items.length} line(s) from ${fromLoc.name} → ${toLoc.name}`
              );

              return {
                mode: "commit",
                committed: true,
                transferId: res.id,
                summary,
                links: {
                  transferUrl: `${origin}/transfers/${res.id}`,
                  transfersUrl: `${origin}/transfers`,
                },
              };
            },
          });
        })
    );
  }

  // 10. void_invoice (via src/app/(app)/billing/actions.ts -> voidInvoice)
  if (can(actor.access, "billVoid")) {
    server.registerTool(
      "void_invoice",
      {
        title: "Void an existing invoice / bill",
        description:
          "Voids an active invoice via the app's own voidInvoice Server Action (restores stock, reverses payments, handles cheques, and reopens any linked quotation). Requires billVoid permission (and oldBills for old bills) plus a reason. ALWAYS call with mode='preview' first, show the visualCard and verificationUrl to the user, and only then commit with a unique idempotencyKey.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          invoiceId: idSchema.optional(),
          number: z.number().int().positive().max(1_000_000_000).optional(),
          reason: z.string().trim().min(1, "Give a reason for voiding").max(200),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "billVoid");
          if ((args.invoiceId ? 1 : 0) + (args.number ? 1 : 0) !== 1) {
            throw new McpToolError("Provide exactly one of invoiceId or number.");
          }
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "void_invoice",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          const invoice = await prisma.invoice.findFirst({
            where: args.invoiceId ? { id: args.invoiceId } : { number: args.number! },
            include: {
              customer: { select: { id: true, name: true } },
              items: {
                include: {
                  product: { select: { name: true, size: true, variant: true } },
                },
              },
              payments: PAYMENTS_WITH_CHEQUE,
            },
          });
          if (!invoice) throw new McpToolError("Invoice not found.");
          if (invoice.isOld && !can(actor.access, "oldBills")) {
            throw new McpToolError("Permission denied: voiding old bills requires oldBills permission.");
          }
          if (invoice.status === "VOIDED") {
            throw new McpToolError(`Bill #${invoice.number} is already voided.`);
          }
          // The same refusals voidInvoiceTx makes, given here too so a preview never
          // offers a void that the commit would then turn down.
          const refused =
            (await voidBlocker(prisma, invoice.id)) ?? (await closedPeriodError(invoice.date, `Bill #${invoice.number}`));
          if (refused) throw new McpToolError(refused);

          const totalPaisa = docTotal(invoice);
          const paidPaisa = sumPaid(invoice.payments);
          const outsidePaidPaisa = outsideCostTotal(invoice.items);
          const summary = {
            invoiceId: invoice.id,
            number: invoice.number,
            date: dateInputValue(invoice.date),
            customer: invoice.customer,
            reason: args.reason,
            total: money(totalPaisa),
            paidAtBilling: money(paidPaisa),
            itemCount: invoice.items.length,
            items: invoice.items.map((it) => ({
              name: it.product
                ? [it.product.name, it.product.size, it.product.variant].filter(Boolean).join(" · ")
                : it.description ?? "Custom item",
              qtyFormatted: formatQtyUnit(it.qtyMilli, it.unit),
              rate: money(it.ratePaisa),
              lineTotal: money(lineTotal(it)),
              isSample: it.isSample,
            })),
          };
          const warnings = [
            `Voiding Bill #${invoice.number} will reverse ${paidPaisa > 0 ? formatPKR(paidPaisa) + " paid at billing, " : ""}restore stock (unless it is an old bill), and reopen any linked quotation.`,
            ...(outsidePaidPaisa > 0
              ? [`This bill paid ${formatPKR(outsidePaidPaisa)} out of Cash or Bank for items bought from outside. Voiding puts that money back.`]
              : []),
            "Voided bills remain visible as VOIDED in history and cannot be un-voided automatically from AI Activity.",
          ];

          if (args.mode === "preview") {
            const doc = {
              kind: "INVOICE" as const,
              title: `VOID Invoice #${invoice.number}`,
              subtitle: `Reason: ${args.reason}`,
              partyLabel: "Customer",
              partyName: invoice.customer.name,
              date: summary.date,
              fields: [
                { label: "Action", value: "VOID (Reverses stock & payments)" },
                { label: "Reason", value: args.reason },
              ],
              lines: summary.items.map((it) => ({
                name: it.name,
                qty: it.qtyFormatted,
                rate: it.rate.formatted,
                amount: it.lineTotal.formatted,
                note: it.isSample ? "Sample" : undefined,
              })),
              totals: [
                { label: "Bill Total", value: summary.total.formatted },
                { label: "Paid at Billing", value: summary.paidAtBilling.formatted },
              ],
              warnings,
              mode: "preview" as const,
              actorName: actor.name,
            };
            return {
              mode: "preview",
              readyToCommit: true,
              warnings,
              summary,
              verificationUrl: buildPreviewUrl(origin, doc),
              visualCard: formatVisualCard(doc),
              nextStep:
                "Show the visualCard, warnings, and verificationUrl to the user for explicit confirmation, then call void_invoice with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "void_invoice",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const fd = new FormData();
              fd.set("invoiceId", invoice.id);
              fd.set("reason", args.reason);
              const res = await runWithMcpActor(actor, () => voidInvoice(fd));
              if (!res.ok) throw new McpToolError(res.error ?? "Could not void invoice.");
              markCommitted({ entityType: "InvoiceVoid", entityId: invoice.id });

              await audit(
                { id: actor.id, username: actor.username },
                "MCP_INVOICE_VOID",
                "Invoice",
                invoice.id,
                `[MCP] Voided Bill #${invoice.number} (${invoice.customer.name}) — ${args.reason}`
              );

              return {
                mode: "commit",
                committed: true,
                invoiceId: invoice.id,
                number: invoice.number,
                status: "VOIDED",
                summary,
                links: {
                  printUrl: `${origin}/billing/${invoice.id}/print`,
                  billingUrl: `${origin}/billing`,
                },
              };
            },
          });
        })
    );
  }
}
