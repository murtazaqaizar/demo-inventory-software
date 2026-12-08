"use client";

// Paper size picker beside the Print button. The choice lives in the URL
// (?paper=A5) so the server can lay the pages out for it, and the last choice
// is remembered on this device so the shop doesn't have to pick it every bill.

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { PAPER_SIZES, type PaperSize } from "@/lib/paper";

const KEY = "print-paper";

export function PaperSelect({ value, explicit }: { value: PaperSize; explicit: boolean }) {
  const router = useRouter();
  const pathname = usePathname();

  const go = (p: PaperSize) => router.replace(`${pathname}?paper=${p}`, { scroll: false });

  // No ?paper= in the URL: fall back to what this device used last time.
  useEffect(() => {
    if (explicit) return;
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(KEY);
    } catch {}
    if (saved && saved !== value && (PAPER_SIZES as string[]).includes(saved)) go(saved as PaperSize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <label className="no-print flex items-center gap-1.5 text-sm text-ink-muted">
      Paper
      <select
        className="rounded border border-line bg-surface px-2 py-1.5 text-sm text-ink"
        value={value}
        onChange={(e) => {
          const p = e.target.value as PaperSize;
          try {
            localStorage.setItem(KEY, p);
          } catch {}
          go(p);
        }}
      >
        {PAPER_SIZES.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
      </select>
    </label>
  );
}
