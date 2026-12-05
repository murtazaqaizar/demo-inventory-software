"use client";

// Undo for old-bill imports — two clicks, like the product import: "Undo" asks
// the server whether it CAN be undone (saves nothing), then confirm. The server
// checks again when the undo runs.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, Panel, PanelHeader } from "@/components/ui";
import { checkBillUndoAction, undoBillImportAction, type BillUndoActionResult } from "./actions";

export type RecentBillImport = {
  id: string;
  fileName: string;
  username: string;
  billCount: number;
  createdAt: string;
  undoneAt: string | null;
  undoneBy: string | null;
};

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-PK", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

export function UndoBillImport({ importId }: { importId: string }) {
  const router = useRouter();
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "confirm"; message: string }
    | { kind: "blocked"; res: Extract<BillUndoActionResult, { ok: false }> }
    | { kind: "done"; message: string }
  >({ kind: "idle" });
  const [pending, startTransition] = useTransition();

  const ask = () =>
    startTransition(async () => {
      const res = await checkBillUndoAction(importId);
      setState(res.ok ? { kind: "confirm", message: res.message } : { kind: "blocked", res });
    });
  const undo = () =>
    startTransition(async () => {
      const res = await undoBillImportAction(importId);
      if (res.ok) {
        setState({ kind: "done", message: res.message });
        router.refresh();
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
        {b.length > 0 && <p className="mt-1 text-ink-muted">Fix or void the wrong bills one by one instead.</p>}
      </div>
    );
  }

  return (
    <Button type="button" variant="secondary" size="sm" onClick={ask} disabled={pending}>
      {pending ? "Checking…" : "Undo this import"}
    </Button>
  );
}

export function RecentBillImports({ imports }: { imports: RecentBillImport[] }) {
  if (imports.length === 0) return null;
  return (
    <Panel className="mt-6 max-w-3xl">
      <PanelHeader title="Recent imports" />
      {imports.map((im) => (
        <div key={im.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-3.5 last:border-0">
          <div className="min-w-0">
            <p className="truncate font-medium text-ink">{im.fileName}</p>
            <p className="text-[13px] text-ink-muted">
              {when(im.createdAt)} · {im.billCount} bill{im.billCount === 1 ? "" : "s"} · by {im.username}
            </p>
          </div>
          {im.undoneAt ? (
            <Badge>
              Undone {when(im.undoneAt)}
              {im.undoneBy ? ` by ${im.undoneBy}` : ""}
            </Badge>
          ) : (
            <UndoBillImport importId={im.id} />
          )}
        </div>
      ))}
    </Panel>
  );
}
