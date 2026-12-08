"use client";

import { useState, useTransition } from "react";
import { setPurchaseOrderStatus } from "./actions";

const LABEL = { OPEN: "Reopen", CANCELLED: "Cancel order" } as const;

// Received is not here: an order is received through "Receive into stock".
export function StatusButton({ id, to }: { id: string; to: "OPEN" | "CANCELLED" }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          start(async () => {
            const res = await setPurchaseOrderStatus(id, to);
            if (!res.ok) setError(res.error ?? "Could not update.");
          })
        }
        className={to === "CANCELLED" ? "text-bad underline hover:text-bad" : "underline"}
      >
        {pending ? "…" : LABEL[to]}
      </button>
      {error && <span className="text-[13px] text-bad">{error}</span>}
    </>
  );
}
