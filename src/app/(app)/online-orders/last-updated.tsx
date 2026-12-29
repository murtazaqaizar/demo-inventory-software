"use client";

import { useEffect, useState } from "react";
import { READ_EVENT } from "@/components/online-orders-watch";

/** When the website was last read. Moves on by itself each time the watcher reads it. */
export function LastUpdated({ initial }: { initial: string | null }) {
  const [live, setLive] = useState<{ from: string | null; text: string } | null>(null);
  useEffect(() => {
    const onRead = () =>
      setLive({ from: initial, text: new Date().toLocaleString("en-PK", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Karachi" }) });
    window.addEventListener(READ_EVENT, onRead);
    return () => window.removeEventListener(READ_EVENT, onRead);
  }, [initial]);
  const text = live && live.from === initial ? live.text : initial;
  return <span className="text-ink-muted">{text ? `Last updated ${text}` : "Not updated yet"}</span>;
}
