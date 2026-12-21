import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { prisma } from "@/lib/prisma";
import { can } from "@/lib/permissions";
import { audit } from "@/lib/audit";
import { formatPKR, rupeesToPaisa } from "@/lib/money";
import { closedPeriodError } from "@/lib/period";
import { isKnownHead, PERSONAL_HEAD } from "@/lib/expense-heads";
import { MissingMoneyAccountError, pickMoneyAccountId } from "@/lib/money-accounts";
import { docTotal, getCustomerBalance, paymentCounts, sumPaid } from "@/lib/receivables";
import { overpaymentWarning } from "@/lib/customer-payments";
import { getSupplierBalance } from "@/lib/suppliers";
import { dateInputValue } from "@/lib/dates";
import { createExpense } from "@/app/(app)/expenses/actions";
import { recordCustomerPayment } from "@/app/(app)/customers/actions";
import { recordSupplierPayment } from "@/app/(app)/suppliers/actions";
import { createCheque } from "@/app/(app)/cheques/actions";
import { runWithMcpActor } from "@/lib/mcp/context";
import { checkIdempotentReplay, runIdempotentWrite } from "@/lib/mcp/idempotency";
import { buildPreviewUrl, formatVisualCard } from "@/lib/mcp/preview-card";
import { hasScope, MCP_SCOPE_WRITE, type McpActor } from "@/lib/mcp/oauth";
import {
  assertPerm,
  dateSchema,
  idSchema,
  McpToolError,
  money,
  runTool,
} from "@/lib/mcp/helpers";
import {
  amountRsSchema,
  assertWriteScope,
  idempotencyKeySchema,
  requireIdempotencyKey,
  WRITE_ANNOTATIONS,
} from "@/lib/mcp/write-helpers";

function assertUniqueIds(items: { id: string }[], label: string) {
  const seen = new Set<string>();
  for (const it of items) {
    if (seen.has(it.id)) {
      throw new McpToolError(`Duplicate ${label} ID "${it.id}" in allocations.`);
    }
    seen.add(it.id);
  }
}

export function registerWriteTools(server: McpServer, actor: McpActor, origin: string) {
  if (!hasScope(actor, MCP_SCOPE_WRITE)) return;

  // 1. record_expense (via src/app/(app)/expenses/actions.ts -> createExpense)
  if (can(actor.access, "expenseAdd")) {
    server.registerTool(
      "record_expense",
      {
        title: "Record a business expense or owner drawing",
        description:
          "Two-step guided entry: ALWAYS call with mode='preview' first, show the resolved summary to the user, and only call with mode='commit' + a unique idempotencyKey after the user confirms. Uses the app's own createExpense Server Action.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          category: z.string().trim().min(1).max(80).optional(),
          amountRs: amountRsSchema,
          date: dateSchema.optional(),
          accountId: idSchema.optional(),
          payMethod: z.enum(["CASH", "CHEQUE", "TRANSFER", "CARD"]).optional(),
          chequeNo: z.string().trim().min(1).max(40).optional(),
          paidTo: z.string().trim().max(80).optional(),
          note: z.string().trim().max(200).optional(),
          personal: z.boolean().optional(),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "expenseAdd");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "record_expense",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          const personal = Boolean(args.personal);
          const category = personal ? PERSONAL_HEAD : args.category ?? "";
          if (!category) throw new McpToolError("Pick an expense category/head (or set personal: true for an owner drawing).");
          if (!personal && !(await isKnownHead(category))) {
            throw new McpToolError(`"${category}" is not one of your shop's expense heads. Call get_shop_context to list valid heads.`);
          }

          const amountPaisa = rupeesToPaisa(args.amountRs);
          const when = args.date ? new Date(args.date) : new Date();
          const closed = await closedPeriodError(when, "An expense");
          if (closed) throw new McpToolError(closed);

          const account = args.accountId
            ? await prisma.moneyAccount.findUnique({ where: { id: args.accountId } })
            : await prisma.moneyAccount.findFirst({ where: { kind: "CASH", active: true }, orderBy: { createdAt: "asc" } });
          if (!account) {
            throw new McpToolError(
              args.accountId
                ? "That money account no longer exists."
                : "There is no Cash account to pay this from."
            );
          }
          if (!account.active) {
            throw new McpToolError(`${account.name} is hidden on the Cash & Bank page. Pick another account.`);
          }

          if (account.kind === "CASH" && args.payMethod && args.payMethod !== "CASH") {
            throw new McpToolError(
              `payMethod "${args.payMethod}" requires a Bank or Wallet account, not Cash account "${account.name}".`
            );
          }
          if (account.kind === "CASH" && args.chequeNo) {
            throw new McpToolError("chequeNo is only valid when paying by CHEQUE from a Bank account.");
          }
          const resolvedPayMethod =
            account.kind === "CASH"
              ? "CASH"
              : args.payMethod && args.payMethod !== "CASH"
                ? args.payMethod
                : "TRANSFER";
          const chequeNo = resolvedPayMethod === "CHEQUE" ? args.chequeNo ?? null : null;
          if (resolvedPayMethod === "CHEQUE" && !chequeNo) {
            throw new McpToolError("chequeNo is required when payMethod is CHEQUE.");
          }

          const summary = {
            type: personal ? "OWNER_DRAWING" : "BUSINESS_EXPENSE",
            category,
            amount: money(amountPaisa),
            date: args.date ?? dateInputValue(when),
            account: { id: account.id, name: account.name, kind: account.kind },
            payMethod: resolvedPayMethod,
            chequeNo,
            paidTo: args.paidTo?.trim() || null,
            note: args.note?.trim() || null,
          };

          if (args.mode === "preview") {
            const doc = {
              kind: "EXPENSE" as const,
              title: personal ? "Owner Withdrawal / Drawing" : "Expense Voucher",
              subtitle: personal ? "Personal drawing (excluded from profit)" : category,
              partyLabel: "Paid To",
              partyName: summary.paidTo ?? undefined,
              date: summary.date,
              fields: [
                { label: "Account", value: `${account.name} (${account.kind})` },
                { label: "Method", value: resolvedPayMethod },
                ...(chequeNo ? [{ label: "Cheque #", value: chequeNo }] : []),
                ...(summary.note ? [{ label: "Note", value: summary.note }] : []),
              ],
              totals: [{ label: "Total Amount", value: summary.amount.formatted }],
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
              nextStep: "Show the visualCard and verificationUrl to the user for confirmation, then call record_expense with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "record_expense",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const beforeAt = new Date();
              const fd = new FormData();
              if (!personal) fd.set("category", category);
              fd.set("amountRs", String(args.amountRs));
              if (args.date) fd.set("date", args.date);
              fd.set("accountId", account.id);
              fd.set("payMethod", resolvedPayMethod);
              if (chequeNo) fd.set("chequeNo", chequeNo);
              if (args.paidTo) fd.set("paidTo", args.paidTo);
              if (args.note) fd.set("note", args.note);
              if (personal) fd.set("personal", "1");

              const res = await runWithMcpActor(actor, () => createExpense(fd));
              if (!res.ok) {
                throw new McpToolError(res.error ?? "Could not record expense.");
              }
              markCommitted();
              const createdExp = await prisma.expense
                .findFirst({
                  where: {
                    amountPaisa,
                    category: personal ? PERSONAL_HEAD : category,
                    createdAt: { gte: new Date(beforeAt.getTime() - 2000) },
                  },
                  orderBy: { createdAt: "desc" },
                  select: { id: true },
                })
                .catch(() => null);
              if (createdExp) markCommitted({ entityType: "Expense", entityId: createdExp.id });

              await audit(
                { id: actor.id, username: actor.username },
                "MCP_EXPENSE_CREATE",
                "Expense",
                null,
                `[MCP] Recorded ${personal ? "owner drawing" : `expense (${category})`} — ${formatPKR(amountPaisa)} from ${account.name}`
              );

              return {
                mode: "commit",
                committed: true,
                summary,
                links: {
                  expensesUrl: `${origin}/expenses`,
                  cashBankUrl: `${origin}/cash-bank`,
                },
              };
            },
          });
        })
    );
  }

  // 2. record_customer_payment (via src/app/(app)/customers/actions.ts -> recordCustomerPayment)
  if (can(actor.access, "customerPay")) {
    server.registerTool(
      "record_customer_payment",
      {
        title: "Record a customer payment received",
        description:
          "Two-step guided entry: ALWAYS call with mode='preview' first, show the customer name, amount, account, bill allocations, and any overpayment warning to the user, and only call with mode='commit' + a unique idempotencyKey after confirmation. Uses the app's own recordCustomerPayment Server Action.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          customerId: idSchema,
          amountRs: amountRsSchema,
          method: z.enum(["CASH", "CHEQUE", "ONLINE"]).default("CASH"),
          accountId: idSchema.optional(),
          note: z.string().trim().max(200).optional(),
          chequeNumber: z.string().trim().min(1).max(40).optional(),
          chequeBank: z.string().trim().min(1).max(80).optional(),
          allocations: z
            .array(
              z.strictObject({
                invoiceId: idSchema,
                amountRs: amountRsSchema,
              })
            )
            .max(50)
            .optional(),
          confirmOverpay: z.boolean().optional(),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "customerPay");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "record_customer_payment",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          const customer = await prisma.customer.findUnique({
            where: { id: args.customerId },
            select: { id: true, name: true, active: true, isCashCustomer: true },
          });
          if (!customer) throw new McpToolError("Customer not found.");
          if (customer.isCashCustomer) {
            throw new McpToolError("Lump-sum payments cannot be recorded against the walk-in Cash Sale account.");
          }

          const amountPaisa = rupeesToPaisa(args.amountRs);
          if (args.method === "CHEQUE" && (!args.chequeNumber || !args.chequeBank)) {
            throw new McpToolError("chequeNumber and chequeBank are required when method is CHEQUE.");
          }
          if (args.method === "CHEQUE" && args.accountId) {
            throw new McpToolError("Do not pass accountId for a CHEQUE payment; cheques enter an account when cleared.");
          }

          let resolvedAccount: { id: string; name: string; kind: string } | null = null;
          if (args.method !== "CHEQUE") {
            try {
              const kind = args.method === "CASH" ? "CASH" : "BANK";
              const acctId = await pickMoneyAccountId(prisma, kind, args.accountId ?? null);
              resolvedAccount = await prisma.moneyAccount.findUnique({
                where: { id: acctId },
                select: { id: true, name: true, kind: true },
              });
            } catch (e) {
              if (e instanceof MissingMoneyAccountError) throw new McpToolError(e.message);
              throw e;
            }
          }

          const allocations = args.allocations ?? [];
          assertUniqueIds(allocations.map((a) => ({ id: a.invoiceId })), "invoice");
          const linkedPaisa = allocations.reduce((s, a) => s + rupeesToPaisa(a.amountRs), 0);
          if (linkedPaisa > amountPaisa) {
            throw new McpToolError(
              `Allocated bills add up to ${formatPKR(linkedPaisa)}, which exceeds the ${formatPKR(amountPaisa)} received.`
            );
          }

          const resolvedAllocations: { invoiceId: string; billNumber: number; amount: ReturnType<typeof money> }[] = [];
          if (allocations.length > 0) {
            const bills = await prisma.invoice.findMany({
              where: { id: { in: allocations.map((a) => a.invoiceId) } },
              select: {
                id: true,
                number: true,
                discountPaisa: true,
                customerId: true,
                status: true,
                items: { select: { qtyMilli: true, ratePaisa: true, isSample: true } },
                payments: { select: { amountPaisa: true, cheque: { select: { status: true } } } },
                allocations: {
                  select: {
                    amountPaisa: true,
                    payment: { select: { amountPaisa: true, reversedAt: true, cheque: { select: { status: true } } } },
                  },
                },
              },
            });
            const byId = new Map(bills.map((b) => [b.id, b]));
            for (const a of allocations) {
              const b = byId.get(a.invoiceId);
              if (!b || b.customerId !== customer.id) {
                throw new McpToolError(`Invoice "${a.invoiceId}" does not belong to ${customer.name}.`);
              }
              if (b.status !== "ACTIVE") {
                throw new McpToolError(`Bill #${b.number} is not an active bill.`);
              }
              const owing =
                docTotal(b) -
                sumPaid(b.payments) -
                b.allocations.filter((x) => paymentCounts(x.payment)).reduce((s, x) => s + x.amountPaisa, 0);
              const allocPaisa = rupeesToPaisa(a.amountRs);
              if (allocPaisa > owing) {
                throw new McpToolError(`Bill #${b.number} only owes ${formatPKR(Math.max(0, owing))}.`);
              }
              resolvedAllocations.push({ invoiceId: b.id, billNumber: b.number, amount: money(allocPaisa) });
            }
          }

          const balanceBefore = await getCustomerBalance(customer.id);
          const overpay = overpaymentWarning(customer.name, balanceBefore, amountPaisa);
          const warnings: string[] = [];
          if (!customer.active) warnings.push(`${customer.name} is currently hidden/inactive.`);
          if (overpay) warnings.push(overpay);

          const summary = {
            customer: { id: customer.id, name: customer.name },
            amount: money(amountPaisa),
            method: args.method,
            account: resolvedAccount,
            cheque:
              args.method === "CHEQUE"
                ? { number: args.chequeNumber ?? null, bank: args.chequeBank ?? null }
                : null,
            allocations: resolvedAllocations,
            unallocatedAdvance: money(amountPaisa - linkedPaisa),
            note: args.note?.trim() || null,
            balanceBefore: money(balanceBefore),
            projectedBalanceAfter: money(balanceBefore - amountPaisa),
          };

          if (args.mode === "preview") {
            const doc = {
              kind: "CUSTOMER_PAYMENT" as const,
              title: "Customer Payment Receipt",
              partyLabel: "Received From",
              partyName: customer.name,
              fields: [
                { label: "Method", value: args.method },
                ...(resolvedAccount ? [{ label: "Account", value: resolvedAccount.name }] : []),
                ...(args.chequeNumber ? [{ label: "Cheque #", value: `${args.chequeNumber} (${args.chequeBank ?? ""})` }] : []),
                ...(summary.note ? [{ label: "Note", value: summary.note }] : []),
              ],
              lines: summary.allocations.map((a) => ({
                name: `Bill #${a.billNumber}`,
                amount: a.amount.formatted,
              })),
              totals: [
                { label: "Balance Before", value: summary.balanceBefore.formatted },
                { label: "Amount Received", value: summary.amount.formatted },
                { label: "Projected Balance", value: summary.projectedBalanceAfter.formatted },
              ],
              warnings,
              mode: "preview" as const,
              actorName: actor.name,
            };
            return {
              mode: "preview",
              readyToCommit: true,
              requiresConfirmOverpay: Boolean(overpay),
              warnings,
              summary,
              verificationUrl: buildPreviewUrl(origin, doc),
              visualCard: formatVisualCard(doc),
              nextStep: overpay
                ? "Show the overpayment warning, visualCard, and verificationUrl to the user. Only commit with confirmOverpay: true and a unique idempotencyKey if they explicitly confirm."
                : "Show the visualCard and verificationUrl to the user for confirmation, then call record_customer_payment with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "record_customer_payment",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const beforeAt = new Date();
              const fd = new FormData();
              fd.set("customerId", customer.id);
              fd.set("amountRs", String(args.amountRs));
              fd.set("method", args.method);
              if (resolvedAccount) fd.set("accountId", resolvedAccount.id);
              if (args.note) fd.set("note", args.note);
              if (args.method === "CHEQUE") {
                if (args.chequeNumber) fd.set("chequeNumber", args.chequeNumber);
                if (args.chequeBank) fd.set("chequeBank", args.chequeBank);
              }
              if (args.confirmOverpay) fd.set("confirmOverpay", "1");
              for (const a of allocations) {
                fd.set(`bill_${a.invoiceId}`, String(a.amountRs));
              }

              const res = await runWithMcpActor(actor, () => recordCustomerPayment(fd));
              if (!res.ok) {
                if (res.overpay) {
                  throw new McpToolError(`${res.overpay} Ask the user to confirm and retry with confirmOverpay: true.`);
                }
                throw new McpToolError(res.error ?? "Could not record customer payment.");
              }
              markCommitted();
              const createdPay = await prisma.payment
                .findFirst({
                  where: {
                    customerId: customer.id,
                    amountPaisa,
                    method: args.method,
                    date: { gte: new Date(beforeAt.getTime() - 2000) },
                  },
                  orderBy: { date: "desc" },
                  select: { id: true },
                })
                .catch(() => null);
              if (createdPay) markCommitted({ entityType: "Payment", entityId: createdPay.id });

              let balanceAfter = balanceBefore - amountPaisa;
              try {
                balanceAfter = await getCustomerBalance(customer.id);
              } catch {
                // fallback to projected balance so a transient read hiccup never fails a committed write
              }
              await audit(
                { id: actor.id, username: actor.username },
                "MCP_CUSTOMER_PAYMENT",
                "Customer",
                customer.id,
                `[MCP] Recorded ${formatPKR(amountPaisa)} (${args.method.toLowerCase()}) from ${customer.name}`
              );

              return {
                mode: "commit",
                committed: true,
                summary: { ...summary, balanceAfter: money(balanceAfter) },
                links: {
                  customerStatementUrl: `${origin}/customers/${customer.id}`,
                  cashBankUrl: `${origin}/cash-bank`,
                },
              };
            },
          });
        })
    );
  }

  // 3. record_supplier_payment (via src/app/(app)/suppliers/actions.ts -> recordSupplierPayment)
  if (can(actor.access, "supplierPay")) {
    server.registerTool(
      "record_supplier_payment",
      {
        title: "Record a payment made to a supplier",
        description:
          "Two-step guided entry: ALWAYS call with mode='preview' first, show the supplier name, amount, account, and credit purchase allocations to the user, and only call with mode='commit' + a unique idempotencyKey after confirmation. Uses the app's own recordSupplierPayment Server Action.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          supplierId: idSchema,
          amountRs: amountRsSchema,
          method: z.enum(["CASH", "BANK"]).default("CASH"),
          accountId: idSchema.optional(),
          note: z.string().trim().max(200).optional(),
          allocations: z
            .array(
              z.strictObject({
                purchaseId: idSchema,
                amountRs: amountRsSchema,
              })
            )
            .max(50)
            .optional(),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "supplierPay");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "record_supplier_payment",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          const supplier = await prisma.supplier.findUnique({
            where: { id: args.supplierId },
            select: { id: true, name: true, active: true },
          });
          if (!supplier) throw new McpToolError("Supplier not found.");

          const amountPaisa = rupeesToPaisa(args.amountRs);
          let resolvedAccount: { id: string; name: string; kind: string } | null = null;
          try {
            const acctId = await pickMoneyAccountId(prisma, args.method, args.accountId ?? null);
            resolvedAccount = await prisma.moneyAccount.findUnique({
              where: { id: acctId },
              select: { id: true, name: true, kind: true },
            });
          } catch (e) {
            if (e instanceof MissingMoneyAccountError) throw new McpToolError(e.message);
            throw e;
          }

          const allocations = args.allocations ?? [];
          assertUniqueIds(allocations.map((a) => ({ id: a.purchaseId })), "purchase");
          const linkedPaisa = allocations.reduce((s, a) => s + rupeesToPaisa(a.amountRs), 0);
          if (linkedPaisa > amountPaisa) {
            throw new McpToolError(
              `Allocated purchases add up to ${formatPKR(linkedPaisa)}, which exceeds the ${formatPKR(amountPaisa)} paid.`
            );
          }

          const resolvedAllocations: { purchaseId: string; purchaseNumber: number; amount: ReturnType<typeof money> }[] = [];
          if (allocations.length > 0) {
            const purchases = await prisma.purchase.findMany({
              where: { id: { in: allocations.map((a) => a.purchaseId) } },
              select: {
                id: true,
                number: true,
                supplierId: true,
                status: true,
                ledgerEntries: { where: { direction: "CHARGE" }, select: { amountPaisa: true } },
                supplierPaid: { select: { amountPaisa: true } },
              },
            });
            const byId = new Map(purchases.map((p) => [p.id, p]));
            for (const a of allocations) {
              const p = byId.get(a.purchaseId);
              if (!p || p.supplierId !== supplier.id) {
                throw new McpToolError(`Purchase "${a.purchaseId}" does not belong to ${supplier.name}.`);
              }
              if (p.status !== "ACTIVE") {
                throw new McpToolError(`Purchase #${p.number} is voided.`);
              }
              const owing =
                p.ledgerEntries.reduce((s, e) => s + e.amountPaisa, 0) -
                p.supplierPaid.reduce((s, x) => s + x.amountPaisa, 0);
              const allocPaisa = rupeesToPaisa(a.amountRs);
              if (allocPaisa > owing) {
                throw new McpToolError(`Purchase #${p.number} only owes ${formatPKR(Math.max(0, owing))}.`);
              }
              resolvedAllocations.push({ purchaseId: p.id, purchaseNumber: p.number, amount: money(allocPaisa) });
            }
          }

          const payableBefore = await getSupplierBalance(supplier.id);
          const warnings: string[] = [];
          if (!supplier.active) warnings.push(`${supplier.name} is currently hidden/inactive.`);
          if (amountPaisa > Math.max(0, payableBefore)) {
            warnings.push(
              `This payment (${formatPKR(amountPaisa)}) is more than what you currently owe ${supplier.name} (${formatPKR(Math.max(0, payableBefore))}); the extra will remain as an advance.`
            );
          }

          const summary = {
            supplier: { id: supplier.id, name: supplier.name },
            amount: money(amountPaisa),
            method: args.method,
            account: resolvedAccount,
            allocations: resolvedAllocations,
            unallocatedAdvance: money(amountPaisa - linkedPaisa),
            note: args.note?.trim() || null,
            payableBefore: money(payableBefore),
            projectedPayableAfter: money(payableBefore - amountPaisa),
          };

          if (args.mode === "preview") {
            const doc = {
              kind: "SUPPLIER_PAYMENT" as const,
              title: "Supplier Payment Voucher",
              partyLabel: "Paid To",
              partyName: supplier.name,
              fields: [
                { label: "Method", value: args.method },
                ...(resolvedAccount ? [{ label: "Account", value: resolvedAccount.name }] : []),
                ...(summary.note ? [{ label: "Note", value: summary.note }] : []),
              ],
              lines: summary.allocations.map((a) => ({
                name: `Purchase #${a.purchaseNumber}`,
                amount: a.amount.formatted,
              })),
              totals: [
                { label: "Payable Before", value: summary.payableBefore.formatted },
                { label: "Amount Paid", value: summary.amount.formatted },
                { label: "Projected Payable", value: summary.projectedPayableAfter.formatted },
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
              nextStep: "Show the visualCard and verificationUrl to the user for confirmation, then call record_supplier_payment with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "record_supplier_payment",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const beforeAt = new Date();
              const fd = new FormData();
              fd.set("supplierId", supplier.id);
              fd.set("amountRs", String(args.amountRs));
              fd.set("method", args.method);
              if (resolvedAccount) fd.set("accountId", resolvedAccount.id);
              if (args.note) fd.set("note", args.note);
              for (const a of allocations) {
                fd.set(`purchase_${a.purchaseId}`, String(a.amountRs));
              }

              const res = await runWithMcpActor(actor, () => recordSupplierPayment(fd));
              if (!res.ok) {
                throw new McpToolError(res.error ?? "Could not record supplier payment.");
              }
              markCommitted();
              const createdEntry = await prisma.supplierLedgerEntry
                .findFirst({
                  where: {
                    supplierId: supplier.id,
                    direction: "PAYMENT",
                    amountPaisa,
                    date: { gte: new Date(beforeAt.getTime() - 2000) },
                  },
                  orderBy: { date: "desc" },
                  select: { id: true },
                })
                .catch(() => null);
              if (createdEntry) markCommitted({ entityType: "SupplierLedgerEntry", entityId: createdEntry.id });

              let payableAfter = payableBefore - amountPaisa;
              try {
                payableAfter = await getSupplierBalance(supplier.id);
              } catch {
                // fallback to projected payable so a transient read hiccup never fails a committed write
              }
              await audit(
                { id: actor.id, username: actor.username },
                "MCP_SUPPLIER_PAYMENT",
                "Supplier",
                supplier.id,
                `[MCP] Paid ${supplier.name} ${formatPKR(amountPaisa)} from ${resolvedAccount?.name ?? args.method.toLowerCase()}`
              );

              return {
                mode: "commit",
                committed: true,
                summary: { ...summary, payableAfter: money(payableAfter) },
                links: {
                  supplierStatementUrl: `${origin}/suppliers/${supplier.id}`,
                  cashBankUrl: `${origin}/cash-bank`,
                },
              };
            },
          });
        })
    );
  }

  // 4. record_cheque (via src/app/(app)/cheques/actions.ts -> createCheque)
  if (can(actor.access, "chequeAdd")) {
    server.registerTool(
      "record_cheque",
      {
        title: "Record a pending cheque (received or issued)",
        description:
          "Two-step guided entry: ALWAYS call with mode='preview' first, show the cheque number, bank, date, direction, amount, and party to the user, and only call with mode='commit' + a unique idempotencyKey after confirmation. Uses the app's own createCheque Server Action.",
        inputSchema: z.strictObject({
          mode: z.enum(["preview", "commit"]),
          idempotencyKey: idempotencyKeySchema.optional(),
          number: z.string().trim().min(1, "Cheque number is required").max(40),
          bank: z.string().trim().min(1, "Bank is required").max(80),
          amountRs: amountRsSchema,
          chequeDate: dateSchema.optional(),
          direction: z.enum(["RECEIVED", "ISSUED"]),
          partyName: z.string().trim().max(100).optional(),
        }),
        annotations: WRITE_ANNOTATIONS,
      },
      (args) =>
        runTool(async () => {
          assertWriteScope(actor);
          assertPerm(actor, "chequeAdd");
          const key = requireIdempotencyKey(args.mode, args.idempotencyKey);
          const idempPayload = { ...args, mode: "commit", idempotencyKey: undefined };
          if (args.mode === "commit") {
            const replayed = await checkIdempotentReplay({
              userId: actor.id,
              toolName: "record_cheque",
              key,
              payload: idempPayload,
            });
            if (replayed) return replayed;
          }

          const amountPaisa = rupeesToPaisa(args.amountRs);
          const chequeDateStr = args.chequeDate ?? dateInputValue(new Date());
          const summary = {
            number: args.number,
            bank: args.bank,
            amount: money(amountPaisa),
            chequeDate: chequeDateStr,
            direction: args.direction,
            status: "PENDING" as const,
            partyName: args.partyName?.trim() || null,
          };

          if (args.mode === "preview") {
            const doc = {
              kind: "CHEQUE" as const,
              title: `Cheque Slip (${args.direction})`,
              partyLabel: args.direction === "RECEIVED" ? "From Party" : "To Party",
              partyName: summary.partyName ?? undefined,
              date: chequeDateStr,
              fields: [
                { label: "Cheque #", value: args.number },
                { label: "Bank", value: args.bank },
                { label: "Status", value: "PENDING" },
              ],
              totals: [{ label: "Amount", value: summary.amount.formatted }],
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
              nextStep: "Show the visualCard and verificationUrl to the user for confirmation, then call record_cheque with mode='commit' and a unique idempotencyKey.",
            };
          }

          return runIdempotentWrite({
            userId: actor.id,
            toolName: "record_cheque",
            key,
            payload: idempPayload,
            execute: async (markCommitted) => {
              const beforeAt = new Date();
              const fd = new FormData();
              fd.set("number", args.number);
              fd.set("bank", args.bank);
              fd.set("amountRs", String(args.amountRs));
              if (args.chequeDate) fd.set("chequeDate", args.chequeDate);
              fd.set("direction", args.direction);
              if (args.partyName) fd.set("partyName", args.partyName);

              const res = await runWithMcpActor(actor, () => createCheque(fd));
              if (!res.ok) {
                throw new McpToolError(res.error ?? "Could not record cheque.");
              }
              markCommitted();
              const createdChq = await prisma.cheque
                .findFirst({
                  where: {
                    number: args.number,
                    bank: args.bank,
                    amountPaisa,
                    createdAt: { gte: new Date(beforeAt.getTime() - 2000) },
                  },
                  orderBy: { createdAt: "desc" },
                  select: { id: true },
                })
                .catch(() => null);
              if (createdChq) markCommitted({ entityType: "Cheque", entityId: createdChq.id });

              await audit(
                { id: actor.id, username: actor.username },
                "MCP_CHEQUE_CREATE",
                "Cheque",
                null,
                `[MCP] Recorded ${args.direction.toLowerCase()} cheque #${args.number} (${args.bank}) — ${formatPKR(amountPaisa)}`
              );

              return {
                mode: "commit",
                committed: true,
                summary,
                links: {
                  chequesUrl: `${origin}/cheques`,
                },
              };
            },
          });
        })
    );
  }
}
