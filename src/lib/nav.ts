import { can, type Access, type Permission } from "@/lib/permissions";

// Four sections carry the top bar; a flat list of fourteen gives no sense of
// which pages are daily and which are monthly (see design/DESIGN.md).
export const SECTIONS = ["Sell", "Stock", "Money", "Admin"] as const;
export type Section = (typeof SECTIONS)[number];

export type NavItem = {
  href: string;
  label: string;
  section: Section;
  // Who sees it: everyone (null), only the OWNER ("owner"), or staff the owner
  // has ticked that permission for (see lib/permissions.ts). The page itself
  // checks the same thing on the server; hiding the link is only the visible half.
  access: Permission | "owner" | null;
};

// Users, Shop details and the Activity log are always OWNER-only. Everything
// else is a per-staff switch on /users.
export const NAV_ITEMS: NavItem[] = [
  { href: "/", label: "Dashboard", section: "Sell", access: null },
  { href: "/billing", label: "Billing", section: "Sell", access: "billing" },
  { href: "/online-orders", label: "Online Orders", section: "Sell", access: "onlineOrders" },
  { href: "/quotations", label: "Quotations", section: "Sell", access: "quotations" },
  { href: "/returns", label: "Returns", section: "Sell", access: "returns" },
  { href: "/purchase-orders", label: "Purchase Orders", section: "Sell", access: "purchaseOrders" },
  { href: "/products", label: "Products / Stock", section: "Stock", access: "products" },
  { href: "/stock-ledger", label: "Stock ledger", section: "Stock", access: "stockLedger" },
  { href: "/transfers", label: "Transfers", section: "Stock", access: "transfers" },
  { href: "/categories", label: "Categories & colors", section: "Stock", access: "categories" },
  { href: "/purchases", label: "Purchases", section: "Stock", access: "purchases" },
  { href: "/aging", label: "Who owes me", section: "Money", access: "aging" },
  { href: "/customers", label: "Customer Credit", section: "Money", access: "customers" },
  { href: "/suppliers", label: "Suppliers (Payables)", section: "Money", access: "suppliers" },
  { href: "/cheques", label: "Cheques", section: "Money", access: "cheques" },
  { href: "/cash-bank", label: "Cash & Bank", section: "Money", access: "cashBank" },
  { href: "/expenses", label: "Expenses", section: "Money", access: "expenses" },
  { href: "/reports", label: "Reports", section: "Money", access: "reports" },
  { href: "/activity", label: "Activity log", section: "Admin", access: "owner" },
  { href: "/ai-activity", label: "AI Activity", section: "Admin", access: "owner" },
  { href: "/users", label: "Users", section: "Admin", access: "owner" },
  { href: "/settings", label: "Shop details", section: "Admin", access: "owner" },
];

export function navFor(access: Access): NavItem[] {
  return NAV_ITEMS.filter((i) =>
    i.access === null ? true : i.access === "owner" ? access.role === "OWNER" : can(access, i.access)
  );
}

/**
 * Group the login's visible items into sections, dropping any section the role
 * cannot see at all — a STAFF user gets no empty "Admin" tab.
 */
export function sectionsFor(access: Access): { section: Section; items: NavItem[] }[] {
  const visible = navFor(access);
  return SECTIONS.map((section) => ({
    section,
    items: visible.filter((i) => i.section === section),
  })).filter((g) => g.items.length > 0);
}

/** Longest-prefix match, so /billing/new highlights Billing rather than Dashboard. */
export function activeItem(pathname: string, items: NavItem[]): NavItem | undefined {
  return items
    .filter((i) => (i.href === "/" ? pathname === "/" : pathname.startsWith(i.href)))
    .sort((a, b) => b.href.length - a.href.length)[0];
}
