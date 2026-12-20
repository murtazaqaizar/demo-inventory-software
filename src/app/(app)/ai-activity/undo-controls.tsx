"use client";

import { useState, useTransition } from "react";
import { undoDayMcpActions, undoSingleMcpAction } from "./actions";

export function UndoActionButton({ actionId, label }: { actionId: string; label: string }) {
  const [pending, startTransition] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        disabled={pending}
        onClick={() => {
          if (!window.confirm(`Undo this AI action (${label})? This will reverse its stock/money changes.`)) {
            return;
          }
          startTransition(async () => {
            const res = await undoSingleMcpAction(actionId);
            setMsg({ ok: res.ok, text: res.message });
          });
        }}
        className="h-[30px] rounded-control border border-red-200 bg-surface px-2.5 text-[12px] font-medium text-red-700 transition-colors hover:bg-red-50 disabled:opacity-50"
      >
        {pending ? "Undoing…" : "Undo"}
      </button>
      {msg && (
        <span className={`max-w-[220px] text-right text-[11px] ${msg.ok ? "text-green-700" : "text-red-700"}`}>
          {msg.text}
        </span>
      )}
    </div>
  );
}

export function UndoDayButton({ day, count }: { day: string; count: number }) {
  const [pending, startTransition] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  return (
    <div className="flex flex-col items-start gap-1.5 sm:items-end">
      <button
        type="button"
        disabled={pending || count === 0}
        onClick={() => {
          if (
            !window.confirm(
              `Undo ALL ${count} undoable AI change${count === 1 ? "" : "s"} from ${day}? Actions are reversed newest-first.`
            )
          ) {
            return;
          }
          startTransition(async () => {
            const res = await undoDayMcpActions(day);
            setMsg({ ok: res.ok, text: res.message });
          });
        }}
        className="h-[38px] rounded-control border border-red-300 bg-red-600 px-4 text-[14px] font-medium text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {pending ? "Undoing day…" : `Undo all for ${day} (${count})`}
      </button>
      {msg && (
        <span className={`max-w-[360px] text-[12px] sm:text-right ${msg.ok ? "text-green-700" : "text-red-700"}`}>
          {msg.text}
        </span>
      )}
    </div>
  );
}
