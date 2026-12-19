import { z } from "zod";
import { rupeesToPaisa } from "@/lib/money";
import { toMilli } from "@/lib/qty";
import { hasScope, MCP_SCOPE_WRITE, type McpActor } from "@/lib/mcp/oauth";
import { McpToolError } from "@/lib/mcp/helpers";

export const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

// Postgres INT4 max paisa is 2,147,483,647 (= Rs 21,474,836.47).
export const MAX_INT4 = 2_147_483_647;
export const MAX_AMOUNT_RS = 21_474_836.47;

export function assertInt4(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < -MAX_INT4 || value > MAX_INT4) {
    throw new McpToolError(`${label} exceeds the maximum supported database integer range.`);
  }
}

export const amountRsSchema = z
  .number()
  .finite("Amount must be a finite number")
  .min(0.01, "Amount must be at least Rs 0.01")
  .max(MAX_AMOUNT_RS, `Amount exceeds maximum allowed (Rs ${MAX_AMOUNT_RS.toLocaleString("en-US")})`)
  .refine(
    (v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6 && rupeesToPaisa(v) >= 1,
    "Amount may have at most 2 decimal places (whole paisa)"
  );

export const nonNegativeAmountRsSchema = z
  .number()
  .finite("Amount must be a finite number")
  .min(0, "Amount cannot be negative")
  .max(MAX_AMOUNT_RS, `Amount exceeds maximum allowed (Rs ${MAX_AMOUNT_RS.toLocaleString("en-US")})`)
  .refine(
    (v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6,
    "Amount may have at most 2 decimal places (whole paisa)"
  );

// Postgres INT4 max qtyMilli is 2,147,483,647 (~2.14M units). Cap safely at 1,000,000 units.
export const qtySchema = z
  .number()
  .finite("Quantity must be a finite number")
  .positive("Quantity must be greater than zero")
  .max(1_000_000, "Quantity exceeds maximum allowed (1,000,000)")
  .refine(
    (v) => Math.abs(v * 1000 - Math.round(v * 1000)) < 1e-6 && toMilli(v) >= 1,
    "Quantity may have at most 3 decimal places"
  );

export const nonNegativeQtySchema = z
  .number()
  .finite("Quantity must be a finite number")
  .min(0, "Quantity cannot be negative")
  .max(1_000_000, "Quantity exceeds maximum allowed (1,000,000)")
  .refine(
    (v) => Math.abs(v * 1000 - Math.round(v * 1000)) < 1e-6,
    "Quantity may have at most 3 decimal places"
  );

export const idempotencyKeySchema = z
  .string()
  .trim()
  .min(8, "idempotencyKey must be at least 8 characters")
  .max(128, "idempotencyKey is too long")
  .regex(/^[a-zA-Z0-9._:-]+$/, "idempotencyKey may only contain letters, numbers, dot, dash, underscore, or colon");

export function assertWriteScope(actor: McpActor) {
  if (!hasScope(actor, MCP_SCOPE_WRITE)) {
    throw new McpToolError(
      "Scope denied: this AI token only has read-only access (mcp:read). Reconnect with write access to record entries."
    );
  }
}

export function requireIdempotencyKey(mode: "preview" | "commit", key?: string): string {
  if (mode === "commit" && !key) {
    throw new McpToolError("idempotencyKey is required when mode is 'commit'.");
  }
  return key ?? "";
}
