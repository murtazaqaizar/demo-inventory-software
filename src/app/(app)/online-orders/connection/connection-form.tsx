"use client";

import { useState } from "react";
import { Button, Input, Label, Select } from "@/components/ui";
import { saveConnection } from "../actions";
import { useAction } from "../order-forms";

type Values = { url: string; keyHint: string | null; startDate: string; stockLocationId: string; enabled: boolean; sendStock: boolean; keepForCounter: string };

export function ConnectionForm({ initial, locations }: { initial: Values; locations: { id: string; name: string }[] }) {
  const { pending, run, result } = useAction();
  const [v, setV] = useState({ ...initial, key: "" });
  const hint = "mt-1.5 text-[13px] text-ink-muted";
  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        run(
          () => saveConnection({ url: v.url, key: v.key, startDate: v.startDate, stockLocationId: v.stockLocationId, enabled: v.enabled, sendStock: v.sendStock, keepForCounter: Number(v.keepForCounter) }),
          (r) => r.ok && setV((x) => ({ ...x, key: "" }))
        );
      }}
    >
      <label className="flex items-center gap-2.5 text-[15px] font-medium">
        <input type="checkbox" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} className="h-4 w-4 accent-[var(--color-accent)]" />
        Read orders from the website
      </label>
      <div>
        <Label htmlFor="url">Website address</Label>
        <Input id="url" value={v.url} onChange={(e) => setV({ ...v, url: e.target.value })} placeholder="https://example.com" maxLength={200} autoComplete="off" />
      </div>
      <div>
        <Label htmlFor="key">Key</Label>
        <Input
          id="key"
          type="password"
          value={v.key}
          onChange={(e) => setV({ ...v, key: e.target.value })}
          placeholder={initial.keyHint ? `Saved, ends in ${initial.keyHint}` : "Paste the key"}
          maxLength={200}
          autoComplete="off"
          className="font-mono"
        />
        <p className={hint}>Made on the website, in Settings, under Shop software. {initial.keyHint && "Leave this empty to keep the saved key."}</p>
      </div>
      <div>
        <Label htmlFor="start">Tally orders from</Label>
        <Input id="start" type="date" value={v.startDate} onChange={(e) => setV({ ...v, startDate: e.target.value })} className="w-auto font-mono" />
        <p className={hint}>Older orders are left out. Pick the day you start using this page.</p>
      </div>
      {locations.length > 1 && (
        <div>
          <Label htmlFor="location">The website sells the stock in</Label>
          <Select id="location" value={v.stockLocationId} onChange={(e) => setV({ ...v, stockLocationId: e.target.value })}>
            <option value="">All locations together</option>
            {locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </Select>
        </div>
      )}
      <fieldset className="flex flex-col gap-3 border-t border-line pt-5">
        <label className="flex items-center gap-2.5 text-[15px] font-medium">
          <input type="checkbox" checked={v.sendStock} onChange={(e) => setV({ ...v, sendStock: e.target.checked })} className="h-4 w-4 accent-[var(--color-accent)]" />
          Send stock counts to the website
        </label>
        <p className="text-[13px] text-ink-muted">
          Every ten minutes while someone has the software open, the website&apos;s count of each matched product becomes the stock here, less what website orders still need. Counts typed on the website are then replaced. The
          key must allow it: tick “may set stock counts” when you make the key.
        </p>
        {v.sendStock && (
          <div>
            <Label htmlFor="keep">Pieces of each product to keep for the counter</Label>
            <Input id="keep" type="number" min={0} max={10000} step={1} required value={v.keepForCounter} onChange={(e) => setV({ ...v, keepForCounter: e.target.value })} className="max-w-[120px] font-mono" />
            <p className={hint}>With 2 here, a product with 5 in stock shows 3 on the website.</p>
          </div>
        )}
      </fieldset>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={pending}>
          {pending ? "Saving…" : "Save"}
        </Button>
        {result && (
          <p role={result.ok ? "status" : "alert"} className={`text-[14px] ${result.ok ? "text-ok" : "text-bad"}`}>
            {result.ok ? result.message : result.error}
          </p>
        )}
      </div>
    </form>
  );
}
