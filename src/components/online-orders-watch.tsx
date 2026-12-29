"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";

export const READ_EVENT = "website-read";

/** Someone is in the middle of something: a field has the cursor, or holds unsaved text. */
const busy = () => {
  const main = document.querySelector("main");
  if (main?.contains(document.activeElement) && document.activeElement?.matches("input, textarea, select")) return true;
  return [...(main?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea") ?? [])].some((f) =>
    f instanceof HTMLInputElement && (f.type === "checkbox" || f.type === "radio") ? f.checked !== f.defaultChecked : f.value !== f.defaultValue
  );
};

/**
 * Keeps website orders arriving while the software is open, and says when one comes in.
 * `version` changes whenever an order is added or changed.
 */
export function OnlineOrdersWatch({ notEntered, version }: { notEntered: number; version: string }) {
  const path = usePathname();
  const showsOrders = path.startsWith("/online-orders") && !path.endsWith("/bill") && !path.endsWith("/connection");
  const [fresh, setFresh] = useState(0);
  const [stale, setStale] = useState<string | null>(null); // the page that shows old orders
  const count = useRef(notEntered);
  const seen = useRef(version);

  useEffect(() => {
    count.current = notEntered;
  }, [notEntered]);

  useEffect(() => {
    let stopped = false;
    async function look() {
      if (document.visibilityState !== "visible") return;
      try {
        const res = await fetch("/api/online-orders/sync", { method: "POST" });
        if (!res.ok || stopped) return;
        const d = (await res.json()) as { ok: boolean; notEntered: number; version: string };
        if (d.ok) window.dispatchEvent(new Event(READ_EVENT));
        const more = d.notEntered - count.current;
        count.current = d.notEntered;
        const changed = d.version !== seen.current;
        seen.current = d.version;
        if (changed && showsOrders) {
          // A full reload, not router.refresh(): see useAction in online-orders/order-forms.tsx.
          if (!busy()) return window.location.reload();
          setStale(path);
        } else if (changed && more > 0) setFresh((n) => n + more);
      } catch {
        // Offline for a moment: the next look tries again.
      }
    }
    look();
    const timer = setInterval(look, 60_000);
    document.addEventListener("visibilitychange", look);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
    };
  }, [path, showsOrders]);

  const line = "flex flex-wrap items-center justify-center gap-3 border-b border-line bg-warn-soft px-4 py-2 text-[15px] text-ink";
  return (
    <div role="status" className="no-print">
      {stale === path ? (
        <div className={line}>
          <span>Website orders changed since this page was opened.</span>
          <button type="button" onClick={() => window.location.reload()} className="font-semibold text-accent underline">
            Show them
          </button>
        </div>
      ) : (
        fresh > 0 && (
          <div className={line}>
            <span>
              {fresh} new website order{fresh > 1 ? "s" : ""}.
            </span>
            <Link href="/online-orders" onClick={() => setFresh(0)} className="font-semibold text-accent underline">
              Open
            </Link>
            <button type="button" onClick={() => setFresh(0)} className="text-ink-muted underline">
              Dismiss
            </button>
          </div>
        )
      )}
    </div>
  );
}
