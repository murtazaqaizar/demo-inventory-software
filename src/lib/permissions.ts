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
  { key: "onlineOrders", label: "Online orders", group: "Sell", hint: "See website orders, the daily tally and conflicts" },
  { key: "onlineTally", label: "Tally online orders", group: "Sell", hint: "Link bills to website orders, and mark an order as not needed" },
  { key: "onlineMatch", label: "Match website products", group: "Sell", hint: "Say which product here each website product is" },
  { key: "quotations", label: "Quotations", group: "Sell" },
  { key: "returns", label: "Returns", group: "Sell" },
  { key: "purchaseOrders", label: "Purchase Orders", group: "Sell" },
  { key: "products", label: "Products / Stock", group: "Stock", hint: "See the product list and stock levels" },
  { key: "productEdit", label: "Add and edit products", group: "Stock", hint: "New products, and changes to their details" },
  { key: "productStock", label: "Change stock", group: "Stock", hint: "Returns in, samples out, adjustments and opening stock" },
  { key: "productDelete", label: "Delete products", group: "Stock", hint: "A product with history is hidden instead" },
  { key: "productImport", label: "Import products", group: "Stock", hint: "Add many products from Excel, with their stock, and undo an import" },
  { key: "stockLedger", label: "Stock ledger", group: "Stock", hint: "In / out history by brand, model or product" },
  { key: "transfers", label: "Transfers", group: "Stock" },
  { key: "categories", label: "Categories & colors", group: "Stock" },
  { key: "purchases", label: "Purchases", group: "Stock", hint: "See purchases and their costs" },
  { key: "purchaseAdd", label: "Add purchases", group: "Stock", hint: "New purchases, and receiving a purchase order into stock" },
  { key: "purchaseEdit", label: "Edit purchases", group: "Stock", hint: "Only on the day the purchase was entered" },
  { key: "purchaseVoid", label: "Void purchases", group: "Stock", hint: "Cancel a purchase: its stock and money are reversed" },
  { key: "customers", label: "Customer Credit", group: "Money", hint: "See the customer list, balances and statements" },
  { key: "customerEdit", label: "Add and edit customers", group: "Money", hint: "Names and phone numbers; opening udhaar and credit limit stay with the owner" },
  { key: "customerPay", label: "Take payments", group: "Money", hint: "Record money received, and choose which bills it is for" },
  { key: "customerReverse", label: "Reverse payments", group: "Money", hint: "Undo a payment: the customer owes it again" },
  { key: "customerDelete", label: "Delete customers", group: "Money", hint: "A customer with bills is hidden instead; also brings them back" },
  { key: "aging", label: "Who owes me", group: "Money" },
  { key: "suppliers", label: "Suppliers (Payables)", group: "Money", hint: "See suppliers, what you owe and their statements" },
  { key: "supplierEdit", label: "Add and edit suppliers", group: "Money", hint: "New suppliers, and changes to their details" },
  { key: "supplierPay", label: "Pay suppliers", group: "Money", hint: "Record payments, and choose which purchases they are for" },
  { key: "supplierDelete", label: "Delete suppliers", group: "Money", hint: "A supplier with history is hidden instead; also brings them back" },
  { key: "cheques", label: "Cheques", group: "Money", hint: "See the cheque list" },
  { key: "chequeAdd", label: "Add cheques", group: "Money", hint: "Record a cheque received or issued" },
  { key: "chequeStatus", label: "Mark cleared or bounced", group: "Money", hint: "Clearing a cheque moves the money in or out" },
  { key: "cashBank", label: "Cash & Bank", group: "Money", hint: "See balances and every money movement" },
  { key: "cashMove", label: "Drawings and transfers", group: "Money", hint: "Owner withdrawals, and moving money between cash and bank" },
  { key: "cashAdjust", label: "Adjust balances", group: "Money", hint: "Opening balances and corrections" },
  { key: "expenses", label: "Expenses", group: "Money", hint: "See the expense list" },
  { key: "expenseAdd", label: "Add expenses", group: "Money", hint: "Record an expense: the money leaves the account" },
  { key: "expenseVoid", label: "Void expenses", group: "Money", hint: "Cancel an expense: the money goes back" },
  { key: "expenseHeads", label: "Manage heads", group: "Money", hint: "Add and remove your own expense heads" },
  { key: "reports", label: "Reports", group: "Money", hint: "Sales, profit, income statement and Excel exports" },
  { key: "costs", label: "See cost prices & profit", group: "Money", hint: "Cost columns on products and the stock ledger" },
] as const;

export type Permission = (typeof PERMISSIONS)[number]["key"];

export const PERMISSION_KEYS: Permission[] = PERMISSIONS.map((p) => p.key);

/**
 * Switches inside a page (client request 2026-12-11: "they choose what things
 * in billing they can give", then the same for the other pages). Each one
 * counts only while its page is on too. Keep each one listed straight after its
 * page in PERMISSIONS: the form on /users indents it there.
 */
export const NEEDS: Partial<Record<Permission, Permission>> = {
  billMake: "billing",
  billEdit: "billing",
  billVoid: "billing",
  billReissue: "billing",
  oldBills: "billing",
  onlineTally: "onlineOrders",
  onlineMatch: "onlineOrders",
  productEdit: "products",
  productStock: "products",
  productDelete: "products",
  productImport: "products",
  purchaseAdd: "purchases",
  purchaseEdit: "purchases",
  purchaseVoid: "purchases",
  customerEdit: "customers",
  customerPay: "customers",
  customerReverse: "customers",
  customerDelete: "customers",
  supplierEdit: "suppliers",
  supplierPay: "suppliers",
  supplierDelete: "suppliers",
  chequeAdd: "cheques",
  chequeStatus: "cheques",
  cashMove: "cashBank",
  cashAdjust: "cashBank",
  expenseAdd: "expenses",
  expenseVoid: "expenses",
  expenseHeads: "expenses",
};

/**
 * What a new staff login gets, and what existing staff were given when
 * permissions arrived: exactly the pages staff could open before (migration
 * 21_staff_permissions writes the same list; 29_billing_permissions and
 * 30_page_permissions add the switches inside each page, for whoever could
 * already do that job). Keep them in step.
 */
export const DEFAULT_STAFF_PERMISSIONS: Permission[] = [
  "billing",
  "billMake",
  "billEdit",
  "quotations",
  "returns",
  "purchaseOrders",
  "products",
  "productEdit",
  "productStock",
  "stockLedger",
  "transfers",
  "categories",
  "customers",
  "customerEdit",
  "customerPay",
];

/**
 * What a new demo login opens: enough to try billing, stock and udhaar. The pages
 * that show how the hard parts work (reports, purchase costs, stock ledger,
 * import, cash) are for the owner to show in person. Tick more on /users.
 */
export const DEMO_PERMISSIONS: Permission[] = ["billing", "billMake", "products", "customers"];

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
