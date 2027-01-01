import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { prisma } from "@/lib/prisma";
import { can } from "@/lib/permissions";
import { audit } from "@/lib/audit";
import { formatPKR, rupeesToPaisa } from "@/lib/money";
import { PRODUCT_INCLUDE } from "@/lib/products";
import { colorsOf, lineColorError } from "@/lib/variants";
import { formatQtyUnit, qtyError, toMilli, unitOf } from "@/lib/qty";
import { SHOP_LOCATION_ID } from "@/lib/locations";
import { MissingMoneyAccountError, requireMoneyAccountId } from "@/lib/money-accounts";
import { getCustomerBalance } from "@/lib/receivables";
import { closedPeriodError } from "@/lib/period";
import { purchaseVoidBlocker } from "@/lib/purchasing";
import { setChequeStatus } from "@/app/(app)/cheques/actions";
import { recordMovement, updateProduct } from "@/app/(app)/products/actions";
import { addMoneyAccount, recordTransfer } from "@/app/(app)/cash-bank/actions";
import { voidPurchase } from "@/app/(app)/purchases/actions";
import { voidExpense } from "@/app/(app)/expenses/actions";
import { reverseCustomerPayment, updateCustomer } from "@/app/(app)/customers/actions";
import { updateSupplier } from "@/app/(app)/suppliers/actions";
import { createBrand, createCategory, createColor, createLocation, createUnit } from "@/app/(app)/categories/actions";
import { setQuotationRejected } from "@/app/(app)/quotations/actions";
import { setPurchaseOrderStatus } from "@/app/(app)/purchase-orders/actions";
import { runWithMcpActor } from "@/lib/mcp/context";
import { checkIdempotentReplay, runIdempotentWrite } from "@/lib/mcp/idempotency";
import { buildPreviewUrl, formatVisualCard } from "@/lib/mcp/preview-card";
import { hasScope, MCP_SCOPE_WRITE, type McpActor } from "@/lib/mcp/oauth";
import { assertPerm, canSeeCosts, idSchema, McpToolError, money, runTool } from "@/lib/mcp/helpers";
import {
  amountRsSchema,
  assertWriteScope,
  idempotencyKeySchema,
  nonNegativeAmountRsSchema,
  nonNegativeQtySchema,
  requireIdempotencyKey,
  WRITE_ANNOTATIONS,
} from "@/lib/mcp/write-helpers";

const DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export function registerOpsAndCatalogTools(server: McpServer, actor: McpActor, origin: string): void {
  if (!hasScope(actor, MCP_SCOPE_WRITE)) return;
  const showCosts = canSeeCosts(actor);

  // ── 1. set_cheque_status (clear/bounce pending cheque) ──────────────────
  if (can(actor.access, "chequeStatus")) {
    server.registerTool(
      "set_cheque_status",
      {
        title: "Mark cheque as cleared or bounced",
        description:
          "Marks a PENDING cheque as CLEARED (moving money in/out of the selected account) or BOUNCED. ALWAYS preview first.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          chequeId: idSchema,
          status: z.enum(["CLEARED", "BOUNCED"]),
          accountId: idSchema.optional(),
          destination: z.enum(["CASH", "BANK"]).default("BANK"),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "chequeStatus");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({ userId: actor.id, toolName: "set_cheque_status", key, payload: idempPayload });
            if (replayed) return replayed;
          }
          const chq = await prisma.cheque.findUnique({ where: { id: args.chequeId } });
          if (!chq) throw new McpToolError("Cheque not found.");
          if (chq.status !== "PENDING") throw new McpToolError(`Cheque #${chq.number} is already ${chq.status.toLowerCase()}.`);
          let account: { id: string; name: string } | null = null;
          if (args.status === "CLEARED" && args.accountId) {
            account = await prisma.moneyAccount.findFirst({ where: { id: args.accountId, active: true }, select: { id: true, name: true } });
            if (!account) throw new McpToolError("Selected money account not found or hidden.");
          } else if (args.status === "CLEARED") {
            // Nothing picked: name the account the save will use.
            try {
              const id = await requireMoneyAccountId(prisma, args.destination);
              account = await prisma.moneyAccount.findUnique({ where: { id }, select: { id: true, name: true } });
            } catch (e) {
              if (e instanceof MissingMoneyAccountError) throw new McpToolError(e.message);
              throw e;
            }
          }
          const summary = {
            chequeId: chq.id,
            number: chq.number,
            bank: chq.bank,
            direction: chq.direction,
            amount: money(chq.amountPaisa),
            newStatus: args.status,
            account: account?.name ?? null,
          };
          if (args.mode === "preview") {
            const doc = {
              kind: "CHEQUE" as const,
              title: `Mark Cheque ${args.status}`,
              partyLabel: "Party",
              partyName: chq.partyName ?? undefined,
              fields: [
                { label: "Cheque #", value: `${chq.number} (${chq.bank})` },
                { label: "Direction", value: chq.direction },
                { label: "New Status", value: args.status },
                ...(summary.account ? [{ label: "Account", value: summary.account }] : []),
              ],
              totals: [{ label: "Amount", value: summary.amount.formatted }],
              mode: "preview" as const,
              actorName: actor.name,
            };
            return { mode: "preview", readyToCommit: true, summary, verificationUrl: buildPreviewUrl(origin, doc), visualCard: formatVisualCard(doc) };
          }
          return runIdempotentWrite({
            userId: actor.id,
            toolName: "set_cheque_status",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const fd = new FormData();
              fd.set("chequeId", chq.id);
              fd.set("status", args.status);
              fd.set("destination", args.destination);
              if (args.accountId) fd.set("accountId", args.accountId);
              const res = await runWithMcpActor(actor, () => setChequeStatus(fd));
              if (!res.ok) throw new McpToolError(res.error ?? "Could not update cheque status.");
              markCommitted({ entityType: "ChequeStatus", entityId: chq.id });
              await audit({ id: actor.id, username: actor.username }, "MCP_CHEQUE_STATUS", "Cheque", chq.id, `[MCP] Cheque #${chq.number} marked ${args.status}`);
              return { mode: "commit", committed: true, summary, links: { chequesUrl: `${origin}/cheques` } };
            },
          });
        })
    );
  }

  // ── 2. adjust_stock (± adjustment, return_in, sample_out) ───────────────
  if (can(actor.access, "productStock")) {
    server.registerTool(
      "adjust_stock",
      {
        title: "Adjust product stock (±)",
        description:
          "Records a manual stock adjustment (signed qty, e.g. -3 or +5), sample out, or return in at a location. ALWAYS preview first.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          productId: idSchema,
          colorId: idSchema.optional(),
          locationId: idSchema.optional(),
          kind: z.enum(["ADJUST", "RETURN_IN", "SAMPLE_OUT"]).default("ADJUST"),
          qty: z.number().finite().refine((v) => v !== 0 && Math.abs(v) <= 1_000_000, "Non-zero quantity within ±1,000,000 required"),
          reason: z.string().trim().min(1, "Give a reason").max(200),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "productStock");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({ userId: actor.id, toolName: "adjust_stock", key, payload: idempPayload });
            if (replayed) return replayed;
          }
          const product = await prisma.product.findUnique({ where: { id: args.productId }, include: PRODUCT_INCLUDE });
          if (!product) throw new McpToolError("Product not found.");
          const unit = unitOf(product);
          const qe = qtyError(Math.abs(toMilli(args.qty)), unit);
          if (qe) throw new McpToolError(`${product.name}: ${qe}`);
          const location = await prisma.location.findUnique({ where: { id: args.locationId ?? SHOP_LOCATION_ID }, select: { id: true, name: true } });
          if (!location) throw new McpToolError("That stock location no longer exists.");
          const color = args.colorId
            ? ((await prisma.color.findUnique({ where: { id: args.colorId }, select: { name: true } }))?.name ?? null)
            : null;
          // The way the save counts it: a return always adds, a sample always takes out.
          const milli = toMilli(args.qty);
          const change = args.kind === "RETURN_IN" ? Math.abs(milli) : args.kind === "SAMPLE_OUT" ? -Math.abs(milli) : milli;
          // The same refusals as recordMovement, which checks again as it saves.
          if (args.kind === "RETURN_IN" && milli < 0) {
            throw new McpToolError("Return in only adds goods back. To take them out again use ADJUST with a minus.");
          }
          const shelf = await prisma.stockMovement.aggregate({
            where: { productId: product.id, colorId: args.colorId ?? null, locationId: location.id },
            _sum: { qtyMilli: true },
          });
          const inHand = shelf._sum.qtyMilli ?? 0;
          // Stock left in no color, or in a color since removed, can only be brought back to zero.
          const colorErr = lineColorError(product.name, colorsOf(product).map((c) => c.id), args.colorId ?? null);
          if (colorErr && (inHand === 0 || Math.sign(change) !== -Math.sign(inHand) || (change > 0 && inHand + change > 0))) {
            throw new McpToolError(colorErr);
          }
          if (change < 0 && inHand + change < 0) {
            throw new McpToolError(
              `Only ${formatQtyUnit(Math.max(0, inHand), unit.short)} is in stock in ${location.name}, so you can't take out ${formatQtyUnit(-change, unit.short)}.`
            );
          }
          const summary = { product: { id: product.id, name: product.name, code: product.code }, kind: args.kind, qty: change / 1000, color, colorId: args.colorId ?? null, location: location.name, locationId: location.id, reason: args.reason };
          if (args.mode === "preview") {
            const doc = {
              kind: "TRANSFER" as const,
              title: "Stock Adjustment Slip",
              partyLabel: "Product",
              partyName: `${product.name} (${product.code})`,
              fields: [
                { label: "Type", value: args.kind },
                { label: "Quantity", value: `${change > 0 ? "+" : "-"}${formatQtyUnit(Math.abs(change), unit.short)}` },
                ...(color ? [{ label: "Color", value: color }] : []),
                { label: "Location", value: location.name },
                { label: "Reason", value: args.reason },
              ],
              mode: "preview" as const,
              actorName: actor.name,
            };
            return { mode: "preview", readyToCommit: true, summary, verificationUrl: buildPreviewUrl(origin, doc), visualCard: formatVisualCard(doc) };
          }
          return runIdempotentWrite({
            userId: actor.id,
            toolName: "adjust_stock",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const fd = new FormData();
              fd.set("productId", args.productId);
              fd.set("kind", args.kind);
              fd.set("qty", String(args.qty));
              fd.set("reason", args.reason);
              if (args.colorId) fd.set("colorId", args.colorId);
              if (args.locationId) fd.set("locationId", args.locationId);
              const res = await runWithMcpActor(actor, () => recordMovement(fd));
              if (!res.ok) throw new McpToolError(res.error ?? "Could not adjust stock.");
              markCommitted({ entityType: "StockAdjustment", entityId: product.id });
              return { mode: "commit", committed: true, summary, links: { ledgerUrl: `${origin}/products/${product.id}/ledger` } };
            },
          });
        })
    );
  }

  // ── 3. cash_bank_transfer ───────────────────────────────────────────────
  if (can(actor.access, "cashMove")) {
    server.registerTool(
      "cash_bank_transfer",
      {
        title: "Transfer money between Cash / Bank / Wallet accounts",
        description: "Moves money from one active money account to another (e.g. Cash in Hand -> UBL). ALWAYS preview first.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          fromAccountId: idSchema,
          toAccountId: idSchema,
          amountRs: amountRsSchema,
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "cashMove");
          if (args.fromAccountId === args.toAccountId) throw new McpToolError("Pick two different accounts.");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({ userId: actor.id, toolName: "cash_bank_transfer", key, payload: idempPayload });
            if (replayed) return replayed;
          }
          const accts = await prisma.moneyAccount.findMany({ where: { id: { in: [args.fromAccountId, args.toAccountId] } }, select: { id: true, name: true, active: true } });
          const hidden = accts.find((a) => !a.active);
          if (hidden) throw new McpToolError(`${hidden.name} is hidden on the Cash & Bank page. Pick another account.`);
          const pick = (id: string) => accts.filter((a) => a.id === id).map((a) => ({ id: a.id, name: a.name }))[0];
          const from = pick(args.fromAccountId);
          const to = pick(args.toAccountId);
          if (!from || !to) throw new McpToolError("One of those accounts does not exist.");
          const amt = money(rupeesToPaisa(args.amountRs));
          const summary = { from, to, amount: amt };
          if (args.mode === "preview") {
            const doc = {
              kind: "TRANSFER" as const,
              title: "Cash / Bank Transfer",
              subtitle: `${from.name} → ${to.name}`,
              fields: [
                { label: "From", value: from.name },
                { label: "To", value: to.name },
              ],
              totals: [{ label: "Amount", value: amt.formatted }],
              mode: "preview" as const,
              actorName: actor.name,
            };
            return { mode: "preview", readyToCommit: true, summary, verificationUrl: buildPreviewUrl(origin, doc), visualCard: formatVisualCard(doc) };
          }
          return runIdempotentWrite({
            userId: actor.id,
            toolName: "cash_bank_transfer",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const fd = new FormData();
              fd.set("fromAccountId", from.id);
              fd.set("toAccountId", to.id);
              fd.set("amountRs", String(args.amountRs));
              const res = await runWithMcpActor(actor, () => recordTransfer(fd));
              if (!res.ok) throw new McpToolError(res.error ?? "Could not transfer money.");
              markCommitted({ entityType: "MoneyTransfer", entityId: from.id });
              return { mode: "commit", committed: true, summary, links: { cashBankUrl: `${origin}/cash-bank` } };
            },
          });
        })
    );
  }

  // ── 4. add_money_account ────────────────────────────────────────────────
  if (can(actor.access, "cashAdjust")) {
    server.registerTool(
      "add_money_account",
      {
        title: "Add a bank / wallet / cash account",
        description: "Creates a new MoneyAccount (e.g. UBL 1, JazzCash, Easypaisa) with an optional opening balance.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          name: z.string().trim().min(1).max(40),
          kind: z.enum(["CASH", "BANK"]).default("BANK"),
          detail: z.string().trim().max(80).optional(),
          openingRs: nonNegativeAmountRsSchema.default(0),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "cashAdjust");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({ userId: actor.id, toolName: "add_money_account", key, payload: idempPayload });
            if (replayed) return replayed;
          }
          const summary = { name: args.name, kind: args.kind, detail: args.detail ?? null, openingBalance: money(rupeesToPaisa(args.openingRs)) };
          if (args.mode === "preview") {
            const doc = {
              kind: "EXPENSE" as const,
              title: "New Money Account",
              partyLabel: "Account Name",
              partyName: args.name,
              fields: [{ label: "Type", value: args.kind }, ...(args.detail ? [{ label: "Detail", value: args.detail }] : [])],
              totals: [{ label: "Opening Balance", value: summary.openingBalance.formatted }],
              mode: "preview" as const,
              actorName: actor.name,
            };
            return { mode: "preview", readyToCommit: true, summary, verificationUrl: buildPreviewUrl(origin, doc), visualCard: formatVisualCard(doc) };
          }
          return runIdempotentWrite({
            userId: actor.id,
            toolName: "add_money_account",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const fd = new FormData();
              fd.set("name", args.name);
              fd.set("kind", args.kind);
              if (args.detail) fd.set("detail", args.detail);
              fd.set("openingRs", String(args.openingRs));
              const res = await runWithMcpActor(actor, () => addMoneyAccount(fd));
              if (!res.ok) throw new McpToolError(res.error ?? "Could not add account.");
              markCommitted();
              const createdAcct = await prisma.moneyAccount
                .findFirst({ where: { name: args.name }, select: { id: true } })
                .catch(() => null);
              if (createdAcct) markCommitted({ entityType: "MoneyAccount", entityId: createdAcct.id });
              return { mode: "commit", committed: true, summary, links: { cashBankUrl: `${origin}/cash-bank` } };
            },
          });
        })
    );
  }

  // ── 5. void_purchase ────────────────────────────────────────────────────
  if (can(actor.access, "purchaseVoid")) {
    server.registerTool(
      "void_purchase",
      {
        title: "Void a purchase",
        description: "Voids an active purchase (reverses stock, supplier charge, cash/bank payment, and reopens linked PO). ALWAYS preview first.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          purchaseId: idSchema,
          reason: z.string().trim().min(1).max(200),
        }),
        annotations: DESTRUCTIVE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "purchaseVoid");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({ userId: actor.id, toolName: "void_purchase", key, payload: idempPayload });
            if (replayed) return replayed;
          }
          const p = await prisma.purchase.findUnique({ where: { id: args.purchaseId }, include: { items: true, supplier: { select: { name: true } } } });
          if (!p) throw new McpToolError("Purchase not found.");
          if (p.status === "VOIDED") throw new McpToolError(`Purchase #${p.number} is already voided.`);
          const blocked = await purchaseVoidBlocker(prisma, p);
          if (blocked) throw new McpToolError(blocked);
          const summary = { purchaseId: p.id, number: p.number, supplier: p.supplier?.name ?? "Cash / No supplier", reason: args.reason };
          if (args.mode === "preview") {
            const doc = {
              kind: "PURCHASE" as const,
              title: `VOID Purchase #${p.number}`,
              partyLabel: "Supplier",
              partyName: summary.supplier,
              fields: [{ label: "Reason", value: args.reason }],
              warnings: ["This voids the purchase, removes its stock, reverses payment/supplier charge, and reopens any linked PO."],
              mode: "preview" as const,
              actorName: actor.name,
            };
            return { mode: "preview", readyToCommit: true, summary, verificationUrl: buildPreviewUrl(origin, doc), visualCard: formatVisualCard(doc) };
          }
          return runIdempotentWrite({
            userId: actor.id,
            toolName: "void_purchase",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const fd = new FormData();
              fd.set("purchaseId", p.id);
              fd.set("reason", args.reason);
              const res = await runWithMcpActor(actor, () => voidPurchase(fd));
              if (!res.ok) throw new McpToolError(res.error ?? "Could not void purchase.");
              markCommitted({ entityType: "PurchaseVoid", entityId: p.id });
              return { mode: "commit", committed: true, summary, links: { purchaseUrl: `${origin}/purchases/${p.id}` } };
            },
          });
        })
    );
  }

  // ── 6. void_expense ─────────────────────────────────────────────────────
  if (can(actor.access, "expenseVoid")) {
    server.registerTool(
      "void_expense",
      {
        title: "Void an expense",
        description: "Voids an expense and puts the money back into the account it left. ALWAYS preview first.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          expenseId: idSchema,
          reason: z.string().trim().min(1).max(200),
        }),
        annotations: DESTRUCTIVE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "expenseVoid");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({ userId: actor.id, toolName: "void_expense", key, payload: idempPayload });
            if (replayed) return replayed;
          }
          const e = await prisma.expense.findUnique({ where: { id: args.expenseId } });
          if (!e) throw new McpToolError("Expense not found.");
          if (e.voidedAt) throw new McpToolError("Expense is already voided.");
          const closed = await closedPeriodError(e.date, "This expense");
          if (closed) throw new McpToolError(closed);
          const summary = { expenseId: e.id, category: e.category, amount: money(e.amountPaisa), reason: args.reason };
          if (args.mode === "preview") {
            const doc = {
              kind: "EXPENSE" as const,
              title: "VOID Expense",
              subtitle: e.category,
              fields: [{ label: "Reason", value: args.reason }],
              totals: [{ label: "Refund to Account", value: formatPKR(e.amountPaisa) }],
              mode: "preview" as const,
              actorName: actor.name,
            };
            return { mode: "preview", readyToCommit: true, summary, verificationUrl: buildPreviewUrl(origin, doc), visualCard: formatVisualCard(doc) };
          }
          return runIdempotentWrite({
            userId: actor.id,
            toolName: "void_expense",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const fd = new FormData();
              fd.set("expenseId", e.id);
              fd.set("reason", args.reason);
              const res = await runWithMcpActor(actor, () => voidExpense(fd));
              if (!res.ok) throw new McpToolError(res.error ?? "Could not void expense.");
              markCommitted({ entityType: "ExpenseVoid", entityId: e.id });
              return { mode: "commit", committed: true, summary, links: { expensesUrl: `${origin}/expenses` } };
            },
          });
        })
    );
  }

  // ── 7. reverse_customer_payment ─────────────────────────────────────────
  if (can(actor.access, "customerReverse")) {
    server.registerTool(
      "reverse_customer_payment",
      {
        title: "Reverse a customer payment",
        description: "Reverses a customer payment (returns money out of the account and restores what the customer owes). ALWAYS preview first.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          paymentId: idSchema,
          reason: z.string().trim().min(1).max(200),
        }),
        annotations: DESTRUCTIVE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "customerReverse");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({ userId: actor.id, toolName: "reverse_customer_payment", key, payload: idempPayload });
            if (replayed) return replayed;
          }
          const pay = await prisma.payment.findUnique({ where: { id: args.paymentId }, include: { customer: { select: { id: true, name: true } } } });
          if (!pay) throw new McpToolError("Payment not found.");
          if (pay.reversedAt) throw new McpToolError("Payment is already reversed.");
          const summary = { paymentId: pay.id, customer: pay.customer, amount: money(pay.amountPaisa), method: pay.method, reason: args.reason };
          if (args.mode === "preview") {
            const doc = {
              kind: "CUSTOMER_PAYMENT" as const,
              title: "REVERSE Customer Payment",
              partyLabel: "Customer",
              partyName: pay.customer.name,
              fields: [{ label: "Method", value: pay.method }, { label: "Reason", value: args.reason }],
              totals: [{ label: "Reversed Amount", value: summary.amount.formatted }],
              mode: "preview" as const,
              actorName: actor.name,
            };
            return { mode: "preview", readyToCommit: true, summary, verificationUrl: buildPreviewUrl(origin, doc), visualCard: formatVisualCard(doc) };
          }
          return runIdempotentWrite({
            userId: actor.id,
            toolName: "reverse_customer_payment",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const fd = new FormData();
              fd.set("paymentId", pay.id);
              fd.set("reason", args.reason);
              const res = await runWithMcpActor(actor, () => reverseCustomerPayment(fd));
              if (!res.ok) throw new McpToolError(res.error ?? "Could not reverse payment.");
              markCommitted({ entityType: "PaymentReverse", entityId: pay.id });
              return { mode: "commit", committed: true, summary, links: { customerUrl: `${origin}/customers/${pay.customer.id}` } };
            },
          });
        })
    );
  }

  // ── 8–12. Catalog Setup (category, brand, color, unit, location) ────────
  if (can(actor.access, "categories")) {
    server.registerTool(
      "create_category",
      {
        title: "Create a product category",
        description: "Adds a new product category tied to a unitId.",
        inputSchema: z.strictObject({ name: z.string().trim().min(1).max(40), unitId: idSchema }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "categories");
          const fd = new FormData();
          fd.set("name", args.name);
          fd.set("unitId", args.unitId);
          const res = await runWithMcpActor(actor, () => createCategory(fd));
          if (!res.ok) throw new McpToolError(res.error ?? "Could not create category.");
          return { ok: true, message: res.message ?? `${args.name} added.` };
        })
    );

    server.registerTool(
      "create_brand",
      {
        title: "Create a product brand",
        description: "Adds a new brand (e.g. Bosch, Makita, INGCO).",
        inputSchema: z.strictObject({ name: z.string().trim().min(1).max(40) }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "categories");
          const fd = new FormData();
          fd.set("name", args.name);
          const res = await runWithMcpActor(actor, () => createBrand(fd));
          if (!res.ok) throw new McpToolError(res.error ?? "Could not create brand.");
          return { ok: true, message: res.message ?? `${args.name} added.` };
        })
    );

    server.registerTool(
      "create_color",
      {
        title: "Create a product color swatch",
        description: "Adds a new color with a hex swatch (e.g. #1e40af).",
        inputSchema: z.strictObject({
          name: z.string().trim().min(1).max(40),
          hex: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a 6-digit hex color like #1e40af"),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "categories");
          const fd = new FormData();
          fd.set("name", args.name);
          fd.set("hex", args.hex);
          const res = await runWithMcpActor(actor, () => createColor(fd));
          if (!res.ok) throw new McpToolError(res.error ?? "Could not create color.");
          return { ok: true, message: res.message ?? `${args.name} added.` };
        })
    );
  }

  if (actor.role === "OWNER") {
    server.registerTool(
      "create_unit",
      {
        title: "Create a measurement unit (Owner only)",
        description: "Adds a new measurement unit (e.g. Litre / L, decimals allowed).",
        inputSchema: z.strictObject({
          name: z.string().trim().min(1).max(30),
          short: z.string().trim().min(1).max(10),
          decimals: z.boolean().default(false),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          if (actor.role !== "OWNER") throw new McpToolError("Owner only.");
          const fd = new FormData();
          fd.set("name", args.name);
          fd.set("short", args.short);
          if (args.decimals) fd.set("decimals", "1");
          const res = await runWithMcpActor(actor, () => createUnit(fd));
          if (!res.ok) throw new McpToolError(res.error ?? "Could not create unit.");
          return { ok: true, message: res.message ?? `${args.name} added.` };
        })
    );

    server.registerTool(
      "create_location",
      {
        title: "Create a stock location (Owner only)",
        description: "Adds a new stock location (e.g. Warehouse, Godown 2).",
        inputSchema: z.strictObject({ name: z.string().trim().min(1).max(40) }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          if (actor.role !== "OWNER") throw new McpToolError("Owner only.");
          const fd = new FormData();
          fd.set("name", args.name);
          const res = await runWithMcpActor(actor, () => createLocation(fd));
          if (!res.ok) throw new McpToolError(res.error ?? "Could not create location.");
          return { ok: true, message: res.message ?? `${args.name} added.` };
        })
    );
  }

  // ── 13–15. Edit Customer, Supplier, Product ─────────────────────────────
  if (can(actor.access, "customerEdit")) {
    server.registerTool(
      "edit_customer",
      {
        title: "Edit an existing customer",
        description:
          "Updates customer name, phone, and (Owner only) opening balance or credit limit. A change to openingBalanceRs or creditLimitRs changes money: ALWAYS call with mode='preview' first, show the old and new amounts to the user, then call with mode='commit' and a unique idempotencyKey. Name and phone alone save straight away unless mode='preview'.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]).optional(),
          idempotencyKey: idempotencyKeySchema.optional(),
          customerId: idSchema,
          name: z.string().trim().min(1).max(120),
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
          if (actor.role !== "OWNER" && (args.openingBalanceRs !== undefined || args.creditLimitRs !== undefined)) {
            throw new McpToolError("Only the Owner can change opening balance or credit limit.");
          }
          // What the customer owes: shown before it is saved, and saved once.
          const changesMoney = args.openingBalanceRs !== undefined || args.creditLimitRs !== undefined;
          const mode = args.mode ?? (changesMoney ? "preview" : "commit");
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          const key = changesMoney ? requireIdempotencyKey(mode, args.idempotencyKey) : "";
          if (changesMoney && mode === "commit") {
            const replayed = await checkIdempotentReplay({ userId: actor.id, toolName: "edit_customer", key, payload: idempPayload });
            if (replayed) return replayed;
          }
          const existing = await prisma.customer.findUnique({
            where: { id: args.customerId },
            select: { name: true, phone: true, openingBalancePaisa: true, creditLimitPaisa: true, isCashCustomer: true },
          });
          if (!existing) throw new McpToolError("Customer not found.");
          if (existing.isCashCustomer) throw new McpToolError("The Cash Sale customer cannot be edited.");
          const fd = new FormData();
          fd.set("customerId", args.customerId);
          fd.set("name", args.name);
          const phone = args.phone !== undefined ? args.phone : (existing.phone ?? "");
          if (phone) fd.set("phone", phone);
          if (args.openingBalanceRs !== undefined) fd.set("openingBalanceRs", String(args.openingBalanceRs));
          if (args.creditLimitRs !== undefined) fd.set("creditLimitRs", String(args.creditLimitRs));
          const save = async () => {
            const res = await runWithMcpActor(actor, () => updateCustomer(fd));
            if (!res.ok) throw new McpToolError(res.error ?? "Could not update customer.");
          };
          if (mode === "commit" && !changesMoney) {
            await save();
            return { ok: true, customerId: args.customerId, name: args.name };
          }

          const openingAfter = args.openingBalanceRs !== undefined ? rupeesToPaisa(args.openingBalanceRs) : existing.openingBalancePaisa;
          const limitAfter = args.creditLimitRs !== undefined ? rupeesToPaisa(args.creditLimitRs) : existing.creditLimitPaisa;
          const balanceBefore = await getCustomerBalance(args.customerId);
          const summary = {
            name: args.name,
            previousName: existing.name,
            phone: phone || null,
            openingBalanceBefore: money(existing.openingBalancePaisa),
            openingBalance: money(openingAfter),
            creditLimitBefore: money(existing.creditLimitPaisa),
            creditLimit: money(limitAfter),
            owesBefore: money(balanceBefore),
            owesAfter: money(balanceBefore + openingAfter - existing.openingBalancePaisa),
          };
          if (mode === "preview") {
            const change = (label: string, before: string, after: string) => (before === after ? [] : [{ label, value: `${before} → ${after}` }]);
            const doc = {
              kind: "CUSTOMER" as const,
              title: "Edit Customer",
              partyLabel: "Customer",
              partyName: existing.name,
              fields: [
                ...change("Name", existing.name, args.name),
                ...change("Phone", existing.phone || "none", phone || "none"),
                ...change("Opening Balance", summary.openingBalanceBefore.formatted, summary.openingBalance.formatted),
                ...change("Credit Limit", summary.creditLimitBefore.formatted, summary.creditLimit.formatted),
                ...change("Customer Owes", summary.owesBefore.formatted, summary.owesAfter.formatted),
              ],
              mode: "preview" as const,
              actorName: actor.name,
            };
            return {
              mode: "preview",
              readyToCommit: true,
              summary,
              verificationUrl: buildPreviewUrl(origin, doc),
              visualCard: formatVisualCard(doc),
              nextStep: "Nothing is saved yet. Show the visualCard to the user for confirmation, then call edit_customer with mode='commit' and a unique idempotencyKey.",
            };
          }
          return runIdempotentWrite({
            userId: actor.id,
            toolName: "edit_customer",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              await save();
              markCommitted({ entityType: "CustomerEdit", entityId: args.customerId });
              return {
                mode: "commit",
                committed: true,
                ok: true,
                customerId: args.customerId,
                name: args.name,
                summary,
                links: { customerStatementUrl: `${origin}/customers/${args.customerId}` },
              };
            },
          });
        })
    );
  }

  if (can(actor.access, "supplierEdit")) {
    server.registerTool(
      "edit_supplier",
      {
        title: "Edit an existing supplier",
        description: "Updates supplier name, phone, and notes.",
        inputSchema: z.strictObject({
          supplierId: idSchema,
          name: z.string().trim().min(1).max(120),
          phone: z.string().trim().max(40).optional(),
          notes: z.string().trim().max(240).optional(),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "supplierEdit");
          const existing = await prisma.supplier.findUnique({ where: { id: args.supplierId }, select: { phone: true, notes: true } });
          if (!existing) throw new McpToolError("Supplier not found.");
          const fd = new FormData();
          fd.set("supplierId", args.supplierId);
          fd.set("name", args.name);
          const phone = args.phone !== undefined ? args.phone : (existing.phone ?? "");
          const notes = args.notes !== undefined ? args.notes : (existing.notes ?? "");
          if (phone) fd.set("phone", phone);
          if (notes) fd.set("notes", notes);
          const res = await runWithMcpActor(actor, () => updateSupplier(fd));
          if (!res.ok) throw new McpToolError(res.error ?? "Could not update supplier.");
          return { ok: true, supplierId: args.supplierId, name: args.name };
        })
    );
  }

  if (can(actor.access, "productEdit")) {
    server.registerTool(
      "edit_product",
      {
        title: "Edit an existing product",
        description:
          "Updates product category, brand, model, size, variant, specification, minStock, colors, and (if permitted) latestCostRs. Only productId is required: anything left out stays as it is.",
        inputSchema: z.strictObject({
          productId: idSchema,
          categoryId: idSchema.optional(),
          brandId: idSchema.optional(),
          model: z.string().trim().max(80).optional(),
          size: z.string().trim().max(80).optional(),
          variant: z.string().trim().max(80).optional(),
          specification: z.string().trim().max(160).optional(),
          minStock: nonNegativeQtySchema.optional(),
          latestCostRs: nonNegativeAmountRsSchema.optional(),
          colorIds: z.array(idSchema).max(30).optional(),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "productEdit");
          if (!showCosts && args.latestCostRs !== undefined) {
            throw new McpToolError("Permission denied: updating product cost requires costs permission.");
          }
          const existing = await prisma.product.findUnique({
            where: { id: args.productId },
            include: { colors: { select: { colorId: true } } },
          });
          if (!existing) throw new McpToolError("Product not found.");
          const fd = new FormData();
          fd.set("productId", args.productId);
          const categoryId = args.categoryId ?? existing.categoryId;
          if (!categoryId) throw new McpToolError("This product has no category yet. Give a categoryId to edit it.");
          fd.set("categoryId", categoryId);
          const brandId = args.brandId !== undefined ? args.brandId : (existing.brandId ?? "");
          const model = args.model !== undefined ? args.model : (existing.model ?? "");
          const size = args.size !== undefined ? args.size : (existing.size ?? "");
          const variant = args.variant !== undefined ? args.variant : (existing.variant ?? "");
          const spec = args.specification !== undefined ? args.specification : (existing.specification ?? "");
          const minStockVal = args.minStock !== undefined ? args.minStock : existing.minStockMilli / 1000;
          if (brandId) fd.set("brandId", brandId);
          if (model) fd.set("model", model);
          if (size) fd.set("size", size);
          if (variant) fd.set("variant", variant);
          if (spec) fd.set("specification", spec);
          fd.set("minStock", String(minStockVal));
          if (showCosts && args.latestCostRs !== undefined) fd.set("latestCostRs", String(args.latestCostRs));
          const finalColorIds = args.colorIds !== undefined ? args.colorIds : existing.colors.map((c) => c.colorId);
          for (const cid of finalColorIds) fd.append("colorIds", cid);
          const res = await runWithMcpActor(actor, () => updateProduct(fd));
          if (!res.ok) throw new McpToolError(res.error ?? "Could not update product.");
          return { ok: true, productId: args.productId };
        })
    );
  }

  // ── 16–17. Quotation reject & PO status ─────────────────────────────────
  if (can(actor.access, "quotations")) {
    server.registerTool(
      "set_quotation_rejected",
      {
        title: "Mark quotation rejected or reopen it",
        description: "Marks an OPEN quotation as REJECTED or reopens a REJECTED quotation back to OPEN.",
        inputSchema: z.strictObject({ quotationId: idSchema, rejected: z.boolean() }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "quotations");
          const res = await runWithMcpActor(actor, () => setQuotationRejected(args.quotationId, args.rejected));
          if (!res.ok) throw new McpToolError(res.error ?? "Could not update quotation.");
          return { ok: true, quotationId: args.quotationId, status: args.rejected ? "REJECTED" : "OPEN" };
        })
    );
  }

  if (can(actor.access, "purchaseOrders")) {
    server.registerTool(
      "set_purchase_order_status",
      {
        title: "Cancel or reopen a purchase order",
        description: "Changes a purchase order status between OPEN and CANCELLED.",
        inputSchema: z.strictObject({ purchaseOrderId: idSchema, status: z.enum(["OPEN", "CANCELLED"]) }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "purchaseOrders");
          const res = await runWithMcpActor(actor, () => setPurchaseOrderStatus(args.purchaseOrderId, args.status));
          if (!res.ok) throw new McpToolError(res.error ?? "Could not update purchase order.");
          return { ok: true, purchaseOrderId: args.purchaseOrderId, status: args.status };
        })
    );
  }
}
