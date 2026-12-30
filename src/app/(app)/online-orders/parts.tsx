import Link from "next/link";
import { Badge } from "@/components/ui";
import { can, type Access } from "@/lib/permissions";
import { PAYMENT, type Tally } from "@/lib/website/tally";

export { PAYMENT };

export const WEB_STATUS: Record<string, string> = {
  PENDING: "New, not confirmed",
  CONFIRMED: "Confirmed",
  READY: "Ready for pickup",
  DISPATCHED: "Dispatched",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
};

/** Pakistan time whatever clock the server runs on. */
export const when = (d: Date) => d.toLocaleString("en-PK", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Karachi" });
export const dayOf = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" }); // YYYY-MM-DD

export function TallyBadge({ tally }: { tally: Tally }) {
  if (tally.state === "OPEN") return <Badge tone={tally.late ? "red" : "amber"}>{tally.late ? "Not entered, late" : "Not entered"}</Badge>;
  if (tally.state === "DIFF") return <Badge tone="red">Entered, different</Badge>;
  if (tally.state === "MATCH") return <Badge tone="green">{tally.accepted ? "Entered, difference accepted" : "Entered, matching"}</Badge>;
  return <Badge>Not needed</Badge>;
}

const link = "inline-flex h-[34px] items-center rounded-control border px-3.5 text-sm font-medium transition-colors duration-150";

export function OnlineTabs({ current, access }: { current: "orders" | "tally" | "pack" | "asked" | "products" | "connection"; access: Access }) {
  const tabs = [
    { key: "orders", href: "/online-orders", label: "Orders", show: true },
    { key: "tally", href: "/online-orders/tally", label: "Daily tally", show: true },
    { key: "pack", href: "/online-orders/pack", label: "To pack", show: true },
    { key: "asked", href: "/online-orders/asked", label: "Asked for", show: can(access, "purchaseOrders") },
    { key: "products", href: "/online-orders/products", label: "Products and stock", show: can(access, "onlineMatch") },
    { key: "connection", href: "/online-orders/connection", label: "Connection", show: access.role === "OWNER" },
  ];
  return (
    <nav aria-label="Online orders pages" className="flex flex-wrap gap-2">
      {tabs
        .filter((t) => t.show)
        .map((t) => (
          <Link
            key={t.key}
            href={t.href}
            aria-current={t.key === current ? "page" : undefined}
            className={`${link} ${t.key === current ? "border-accent bg-accent-soft text-accent" : "border-line-strong bg-surface text-ink hover:bg-surface-alt"}`}
          >
            {t.label}
          </Link>
        ))}
    </nav>
  );
}

/** Filter links inside a panel; the current one is marked. */
export function FilterTabs({ tabs, current }: { tabs: { key: string; label: string; count: number; href: string }[]; current: string }) {
  return (
    <nav aria-label="Filter" className="flex flex-wrap gap-x-6 border-b border-line px-4 md:px-6">
      {tabs.map((t) => (
        <Link
          key={t.key}
          href={t.href}
          aria-current={t.key === current ? "page" : undefined}
          className={`-mb-px border-b-2 py-2.5 text-[15px] font-medium ${t.key === current ? "border-accent text-ink" : "border-transparent text-ink-muted hover:text-ink"}`}
        >
          {t.label} <span className="font-mono text-[13px] text-ink-muted">{t.count}</span>
        </Link>
      ))}
    </nav>
  );
}
