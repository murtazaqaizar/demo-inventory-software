// What each staff login may open (client request 2026-12-05: "the owner can set
// which permission the staff can get, like one staff does not see the billing").
//
// One switch per page, set by the owner on /users. The OWNER role always has
// every switch on. Users, Shop details and the Activity log stay owner-only and
// are not switches at all, so a staff login can never hand itself more access.
//
// The list is stored on User.permissions as these keys. A key that is later
// removed from this list is simply ignored; a new key is off for existing staff
// until the owner ticks it (unless a migration says otherwise).

import type { Role } from "@/generated/prisma/enums";

export const PERMISSIONS = [
  { key: "billing", label: "Billing", group: "Sell", hint: "Open bills, print bills and challans" },
  { key: "billMake", label: "Make bills", group: "Sell", hint: "New bills, and bills from a quotation" },
  { key: "billEdit", label: "Edit bills", group: "Sell", hint: "Only on the day the bill was made" },
  { key: "billVoid", label: "Void bills", group: "Sell", hint: "Cancel a bill: its stock and money are reversed" },
  { key: "billReissue", label: "Re-issue bills", group: "Sell", hint: "Replace a bill from an earlier day: the old one is voided" },
  { key: "oldBills", label: "Old bills", group: "Sell", hint: "Enter old paper bills that don't change stock" },
  { key: "quotations", label: "Quotations", group: "Sell" },
  { key: "returns", label: "Returns", group: "Sell" },
  { key: "purchaseOrders", label: "Purchase Orders", group: "Sell" },
  { key: "products", label: "Products / Stock", group: "Stock", hint: "Product list, add and edit products, stock counts" },
  { key: "stockLedger", label: "Stock ledger", group: "Stock", hint: "In / out history by brand, model or product" },
  { key: "transfers", label: "Transfers", group: "Stock" },
  { key: "categories", label: "Categories & colors", group: "Stock" },
  { key: "purchases", label: "Purchases", group: "Stock", hint: "Shows purchase costs" },
  { key: "customers", label: "Customer Credit", group: "Money", hint: "Customer list, statements and payments received" },
  { key: "aging", label: "Who owes me", group: "Money" },
  { key: "suppliers", label: "Suppliers (Payables)", group: "Money" },
  { key: "cheques", label: "Cheques", group: "Money" },
  { key: "cashBank", label: "Cash & Bank", group: "Money" },
  { key: "expenses", label: "Expenses", group: "Money" },
  { key: "reports", label: "Reports", group: "Money", hint: "Sales, profit, income statement and Excel exports" },
  { key: "costs", label: "See cost prices & profit", group: "Money", hint: "Cost columns on products and the stock ledger" },
] as const;

export type Permission = (typeof PERMISSIONS)[number]["key"];

export const PERMISSION_KEYS: Permission[] = PERMISSIONS.map((p) => p.key);

/**
 * Switches inside a page (client request 2026-12-11: "they choose what things
 * in billing they can give"). Each one counts only while its page is on too.
 */
export const NEEDS: Partial<Record<Permission, Permission>> = {
  billMake: "billing",
  billEdit: "billing",
  billVoid: "billing",
  billReissue: "billing",
  oldBills: "billing",
};

/**
 * What a new staff login gets, and what existing staff were given when
 * permissions arrived: exactly the pages staff could open before (migration
 * 21_staff_permissions writes the same list; 29_billing_permissions adds the
 * two bill switches, which used to be part of Billing). Keep them in step.
 */
export const DEFAULT_STAFF_PERMISSIONS: Permission[] = [
  "billing",
  "billMake",
  "billEdit",
  "quotations",
  "returns",
  "purchaseOrders",
  "products",
  "stockLedger",
  "transfers",
  "categories",
  "customers",
];

export function isPermission(v: string): v is Permission {
  return (PERMISSION_KEYS as string[]).includes(v);
}

/** The stored list, cleaned: unknown keys dropped, duplicates removed. */
export function cleanPermissions(list: readonly string[]): Permission[] {
  return PERMISSION_KEYS.filter((k) => list.includes(k));
}

export type Access = {
  role: Role;
  permissions: Permission[];
};

/**
 * The one rule: the owner can do everything, staff only what is ticked — and a
 * switch inside a page (NEEDS) only while that page is ticked as well.
 */
export function can(access: Access, key: Permission): boolean {
  if (access.role === "OWNER") return true;
  const page = NEEDS[key];
  return access.permissions.includes(key) && (!page || access.permissions.includes(page));
}
