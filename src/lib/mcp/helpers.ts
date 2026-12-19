import { z } from "zod";
import { can, type Permission } from "@/lib/permissions";
import { formatPKR } from "@/lib/money";
import type { McpActor } from "@/lib/mcp/oauth";

export class McpToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpToolError";
  }
}

export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export function assertPerm(actor: McpActor, key: Permission): void {
  if (!can(actor.access, key)) {
    throw new McpToolError("Permission denied: your account does not have access to this section.");
  }
}

export function assertAnyPerm(actor: McpActor, keys: readonly Permission[]): void {
  if (!keys.some((k) => can(actor.access, k))) {
    throw new McpToolError("Permission denied: your account does not have access to this section.");
  }
}

export function canSeeCosts(actor: McpActor): boolean {
  return can(actor.access, "costs");
}

export function money(paisa: number) {
  return {
    paisa,
    rs: Number((paisa / 100).toFixed(2)),
    formatted: formatPKR(paisa),
  };
}

/**
 * Sum all movements per (productId, locationId) from getLocationStockMap(),
 * regardless of colorId (including uncolored or removed-color movements).
 * Key format from src/lib/locations.ts: `${productId}|${colorId ?? ""}|${locationId}`.
 */
export function aggregateByProductLocation(locStockMap: Map<string, number>): Map<string, number> {
  const byProdLoc = new Map<string, number>();
  for (const [k, qty] of locStockMap) {
    const parts = k.split("|");
    if (parts.length < 3) continue;
    const productId = parts[0];
    const locationId = parts[2];
    const key = `${productId}|${locationId}`;
    byProdLoc.set(key, (byProdLoc.get(key) ?? 0) + qty);
  }
  return byProdLoc;
}

export function isRealCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  if (y < 2000 || y > 2100) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export const idSchema = z
  .string()
  .trim()
  .min(1, "ID must not be empty")
  .max(64, "ID is too long")
  .regex(/^[a-zA-Z0-9_-]+$/, "Invalid ID format");

export const dateSchema = z
  .string()
  .trim()
  .refine(isRealCalendarDate, "Date must be a valid YYYY-MM-DD calendar date (year 2000-2100)");

export const monthSchema = z
  .string()
  .trim()
  .regex(/^20\d{2}-(0[1-9]|1[0-2])$/, "Month must be YYYY-MM");

export const yearSchema = z
  .string()
  .trim()
  .regex(/^20\d{2}$/, "Year must be YYYY");

export const querySchema = z.string().trim().max(120, "Search query is too long");

export const limitSchema = z
  .number()
  .int("limit must be a whole number")
  .min(1, "limit must be at least 1")
  .max(100, "limit must be at most 100");

export const docNumberSchema = z
  .number()
  .int("Document number must be a whole number")
  .min(1, "Document number must be positive")
  .max(1_000_000_000, "Document number is out of range");

export function assertDateOrder(from?: string, to?: string): void {
  if (from && to && from > to) {
    throw new McpToolError("Invalid date range: 'from' must be on or before 'to'.");
  }
}

export function okJson(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

export function errText(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Wrap a tool handler so known validation/permission errors return clean text
 * and unexpected failures never leak stack traces, SQL, or environment secrets.
 */
export async function runTool<T>(fn: () => Promise<T>) {
  try {
    const data = await fn();
    return okJson(data);
  } catch (err) {
    if (err instanceof McpToolError) {
      return errText(err.message);
    }
    return errText("Unable to complete request. Check inputs and try again.");
  }
}
