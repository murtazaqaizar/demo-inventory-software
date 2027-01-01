import crypto from "node:crypto";

export type PreviewLine = {
  name: string;
  qty?: string;
  rate?: string;
  amount?: string;
  note?: string;
};

export type PreviewField = {
  label: string;
  value: string;
};

export type VisualPreviewDoc = {
  kind:
    | "INVOICE"
    | "QUOTATION"
    | "PURCHASE"
    | "PURCHASE_ORDER"
    | "RETURN"
    | "TRANSFER"
    | "EXPENSE"
    | "CUSTOMER_PAYMENT"
    | "SUPPLIER_PAYMENT"
    | "CHEQUE"
    | "CUSTOMER"
    | "SUPPLIER"
    | "PRODUCT";
  title: string;
  subtitle?: string;
  partyLabel?: string;
  partyName?: string;
  date?: string;
  fields: PreviewField[];
  lines?: PreviewLine[];
  totals?: PreviewField[];
  warnings?: string[];
  mode: "preview" | "commit";
  actorName?: string;
  exp: number; // unix epoch ms
  v: 1;
};

const PREVIEW_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_PAYLOAD_BYTES = 24_000;

function getPreviewSecret(): string {
  const s = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
  if (s && s.length >= 16) return s;
  if (process.env.NODE_ENV === "production") {
    throw new Error("AUTH_SECRET must be set (>= 16 chars) in production.");
  }
  // Deterministic fallback ONLY for local dev/test when AUTH_SECRET is unset
  return crypto.createHash("sha256").update(`mcp-preview:${process.env.DATABASE_URL ?? "local"}`).digest("hex");
}

function sign(encoded: string): string {
  return crypto.createHmac("sha256", getPreviewSecret()).update(encoded).digest("base64url");
}

/**
 * Create a stateless, HMAC-signed URL for the browser Verification Preview Page.
 * Zero DB writes — keeps preview calls 100% read-only!
 */
export function buildPreviewUrl(
  origin: string,
  doc: Omit<VisualPreviewDoc, "exp" | "v">
): string {
  const payload: VisualPreviewDoc = {
    ...doc,
    exp: Date.now() + PREVIEW_TTL_MS,
    v: 1,
  };
  const json = JSON.stringify(payload);
  const encoded = Buffer.from(json, "utf8").toString("base64url");
  if (encoded.length > MAX_PAYLOAD_BYTES) {
    // Fallback without lines if payload is huge
    const compact: VisualPreviewDoc = {
      ...payload,
      lines: payload.lines?.slice(0, 20),
    };
    const enc2 = Buffer.from(JSON.stringify(compact), "utf8").toString("base64url");
    return `${origin}/ai-activity/preview?p=${encodeURIComponent(enc2)}&s=${encodeURIComponent(sign(enc2))}`;
  }
  return `${origin}/ai-activity/preview?p=${encodeURIComponent(encoded)}&s=${encodeURIComponent(sign(encoded))}`;
}

export function verifyPreviewToken(encoded: string, sig: string): VisualPreviewDoc | null {
  try {
    if (!encoded || !sig || encoded.length > MAX_PAYLOAD_BYTES * 2) return null;
    const expected = sign(encoded);
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as VisualPreviewDoc;
    if (parsed.v !== 1 || typeof parsed.exp !== "number" || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Format a clean Markdown/text receipt card that AI clients (Claude, ChatGPT, Gemini)
 * can display directly to the user so it looks like an invoice / voucher / slip.
 */
export function formatVisualCard(doc: Omit<VisualPreviewDoc, "exp" | "v">): string {
  const lines: string[] = [];
  const badge = doc.mode === "preview" ? "PREVIEW — NOT SAVED YET" : "SAVED & CONFIRMED";
  lines.push(`### ${doc.title}  [${badge}]`);
  if (doc.subtitle) lines.push(`*${doc.subtitle}*`);
  if (doc.partyName) lines.push(`**${doc.partyLabel ?? "Party"}:** ${doc.partyName}`);
  if (doc.date) lines.push(`**Date:** ${doc.date}`);

  if (doc.fields.length > 0) {
    lines.push("");
    for (const f of doc.fields) {
      lines.push(`- **${f.label}:** ${f.value}`);
    }
  }

  if (doc.lines && doc.lines.length > 0) {
    lines.push("");
    lines.push("| Item | Qty | Rate | Amount |");
    lines.push("|---|---:|---:|---:|");
    for (const l of doc.lines) {
      lines.push(`| ${l.name}${l.note ? ` (${l.note})` : ""} | ${l.qty ?? "-"} | ${l.rate ?? "-"} | ${l.amount ?? "-"} |`);
    }
  }

  if (doc.totals && doc.totals.length > 0) {
    lines.push("");
    for (const t of doc.totals) {
      lines.push(`- **${t.label}:** ${t.value}`);
    }
  }

  if (doc.warnings && doc.warnings.length > 0) {
    lines.push("");
    lines.push("**Warnings:**");
    for (const w of doc.warnings) lines.push(`- ⚠️ ${w}`);
  }

  return lines.join("\n");
}
