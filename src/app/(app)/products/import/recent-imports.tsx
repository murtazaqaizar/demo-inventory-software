"use client";

// Undo for bulk imports (client C, 2026-11-30: "what if I upload the wrong file?").
//
// Two clicks, no browser pop-up: "Undo" asks the server whether it CAN be undone
// (checkUndoAction saves nothing) and shows either how many products will be
// removed, with a confirm button, or which products block it and why. The server
// checks again when the undo actually runs.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, Panel, PanelHeader } from "@/components/ui";
import { checkUndoAction, undoImportAction, type UndoActionResult } from "./actions";

export type RecentImport = {
  id: string;
  fileName: string;
  username: string;
  productCount: number;
  remaining: number; // products from this import that still exist
  createdAt: string; // ISO — formatted in the browser, in the viewer's own time zone
  undoneAt: string | null;
  undoneBy: string | null;
};

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-PK", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

export function UndoImport({ importId, onDone }: { importId: string; onDone?: (message: string) => void }) {
  const router = useRouter();
  const [state, setState] = useState<
    { kind: "idle" } | { kind: "confirm"; message: string } | { kind: "blocked"; res: Extract<UndoActionResult, { ok: false }> } | { kind: "done"; message: string }
  >({ kind: "idle" });
  const [pending, startTransition] = useTransition();

  const ask = () =>
    startTransition(async () => {
      const res = await checkUndoAction(importId);
      setState(res.ok ? { kind: "confirm", message: res.message } : { kind: "blocked", res });
    });
  const undo = () =>
    startTransition(async () => {
      const res = await undoImportAction(importId);
      if (res.ok) {
        setState({ kind: "done", message: res.message });
        onDone?.(res.message);
        router.refresh(); // reload the Recent imports list from the server
      } else setState({ kind: "blocked", res });
    });

  if (state.kind === "done") return <p className="text-sm text-ok">{state.message}</p>;

  if (state.kind === "confirm") {
    return (
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="text-sm text-ink">{state.message} This can&apos;t be reversed.</span>
        <Button type="button" variant="danger" size="sm" onClick={undo} disabled={pending}>
          {pending ? "Undoing…" : "Yes, undo"}
        </Button>
        <Button type="button" variant="secondary" size="sm" onClick={() => setState({ kind: "idle" })} disabled={pending}>
          Cancel
        </Button>
      </div>
    );
  }

  if (state.kind === "blocked") {
    const b = state.res.blockers ?? [];
    return (
      <div className="text-sm">
        <p className="text-bad">{state.res.error}</p>
        {b.length > 0 && (
          <ul className="mt-1 list-disc pl-5 text-ink-muted">
            {b.slice(0, 8).map((x) => (
              <li key={x.code}>
                <span className="font-mono text-ink">{x.code}</span> — {x.reasons.join(", ")}
              </li>
            ))}
            {b.length > 8 && <li>…and {b.length - 8} more</li>}
          </ul>
        )}
        {b.length > 0 && (
          <p className="mt-1 text-ink-muted">
            Those products are part of your records now. Fix wrong details on each product instead, or
            hide the ones you don&apos;t sell.
          </p>
        )}
      </div>
    );
  }

  return (
    <Button type="button" variant="secondary" size="sm" onClick={ask} disabled={pending}>
      {pending ? "Checking…" : "Undo this import"}
    </Button>
  );
}

export function RecentImports({ imports }: { imports: RecentImport[] }) {
  if (imports.length === 0) return null;
  return (
    <Panel className="mt-6 max-w-3xl">
      <PanelHeader title="Recent imports" />
      {imports.map((im) => (
        <div key={im.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-3.5 last:border-0">
          <div className="min-w-0">
            <p className="truncate font-medium text-ink">{im.fileName}</p>
            <p className="text-[13px] text-ink-muted">
              {when(im.createdAt)} · {im.productCount} product{im.productCount === 1 ? "" : "s"} · by {im.username}
              {!im.undoneAt && im.remaining < im.productCount && ` · ${im.productCount - im.remaining} since deleted by hand`}
            </p>
          </div>
          {im.undoneAt ? (
            <Badge>
              Undone {when(im.undoneAt)}
              {im.undoneBy ? ` by ${im.undoneBy}` : ""}
            </Badge>
          ) : (
            <UndoImport importId={im.id} />
          )}
        </div>
      ))}
    </Panel>
  );
}
