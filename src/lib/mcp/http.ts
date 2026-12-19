/**
 * Stream-bounded request body reader to prevent unbounded memory buffering
 * on unauthenticated or authenticated JSON / form endpoints.
 */
export async function readBoundedText(
  req: Request,
  maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false; status: 413 }> {
  const cl = req.headers.get("content-length");
  if (cl) {
    const declared = Number(cl);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413 };
    }
  }

  if (!req.body) {
    return { ok: true, text: "" };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, status: 413 };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, text: new TextDecoder("utf-8").decode(combined) };
}

/** Bounded per-instance sliding-window rate limiter for unauthenticated DCR. */
const dcrBuckets = new Map<string, number[]>();
const MAX_DCR_BUCKETS = 500;

export function allowDcrRequest(key: string, maxPerMinute = 30): boolean {
  const now = Date.now();
  const cutoff = now - 60_000;
  const recent = (dcrBuckets.get(key) ?? []).filter((t) => t > cutoff);
  if (recent.length >= maxPerMinute) {
    dcrBuckets.set(key, recent);
    return false;
  }
  recent.push(now);
  dcrBuckets.delete(key); // refresh LRU position
  dcrBuckets.set(key, recent);
  if (dcrBuckets.size > MAX_DCR_BUCKETS) {
    for (const [k, ts] of dcrBuckets) {
      if (ts.every((t) => t <= cutoff)) dcrBuckets.delete(k);
    }
    while (dcrBuckets.size > MAX_DCR_BUCKETS) {
      const oldest = dcrBuckets.keys().next().value;
      if (oldest === undefined) break;
      dcrBuckets.delete(oldest);
    }
  }
  return true;
}
