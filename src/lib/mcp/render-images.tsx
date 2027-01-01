import { ImageResponse } from "next/og";
import { prisma } from "@/lib/prisma";
import { PRODUCT_BRAND } from "@/lib/products";
import { productDetails } from "@/lib/product-label";
import { formatPKR } from "@/lib/money";
import { formatQtyUnit } from "@/lib/qty";
import {
  discountLabel,
  docTotal,
  getLaterPaidByInvoice,
  isBounced,
  lineTotal,
  PAYMENTS_WITH_CHEQUE,
  sumLines,
  sumPaid,
} from "@/lib/receivables";
import { A4_HEIGHT_MM, A4_WIDTH_MM, contactLine, dateFieldOf, drawsArtwork, drawsTextHeader } from "@/lib/letterhead";
import { getBusinessSettings, SETTINGS_ID } from "@/lib/settings";
import { buildStatement } from "@/lib/statement";

const A4_PX_W = 794;
const A4_PX_H = 1123;
const RULED_ROWS = 18;

function fmtDate(d: Date): string {
  return d.toLocaleDateString("en-PK", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "Asia/Karachi",
  });
}

function fmtShortDate(d: Date): string {
  return d.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Asia/Karachi",
  });
}

function cleanText(s: string | null | undefined): string {
  if (!s) return "";
  return s.replaceAll("Â·", "·");
}

/**
 * Renders an exact A4 PNG copy of an invoice matching `/billing/[id]/print`,
 * including the uploaded letterhead image (if configured in BusinessSettings).
 */
export async function renderInvoicePng(opts: {
  invoiceId?: string;
  number?: number;
}): Promise<{ buffer: Buffer; invoiceId: string; number: number; customerName: string; totalFormatted: string } | null> {
  const [settings, rawLetterhead, invoice] = await Promise.all([
    getBusinessSettings(),
    prisma.businessSettings.findUnique({
      where: { id: SETTINGS_ID },
      select: { letterheadImage: true, letterheadMime: true },
    }),
    prisma.invoice.findFirst({
      where: opts.invoiceId ? { id: opts.invoiceId } : { number: opts.number! },
      include: {
        customer: true,
        items: {
          include: {
            product: { include: PRODUCT_BRAND },
            color: { select: { name: true } },
          },
        },
        payments: PAYMENTS_WITH_CHEQUE,
      },
    }),
  ]);

  if (!invoice) return null;

  const subtotal = sumLines(invoice.items);
  const total = docTotal(invoice);
  const paid = sumPaid(invoice.payments);
  const paidLater =
    invoice.status === "ACTIVE"
      ? ((await getLaterPaidByInvoice([invoice.customerId])).get(invoice.id) ?? 0)
      : 0;
  const record = invoice.status === "RECORD";
  const owing = record ? 0 : total - paid - paidLater;

  const hasArtwork =
    drawsArtwork(settings) &&
    Boolean(rawLetterhead?.letterheadImage && rawLetterhead?.letterheadMime);
  const artworkDataUrl =
    hasArtwork && rawLetterhead?.letterheadImage && rawLetterhead?.letterheadMime
      ? `data:${rawLetterhead.letterheadMime};base64,${Buffer.from(rawLetterhead.letterheadImage).toString("base64")}`
      : null;

  const padTop = Math.round((settings.marginTopMm / A4_HEIGHT_MM) * A4_PX_H);
  const padBottom = Math.round((settings.marginBottomMm / A4_HEIGHT_MM) * A4_PX_H);
  const padSide = Math.round((settings.marginSideMm / A4_WIDTH_MM) * A4_PX_W);
  const dateField = dateFieldOf(settings);
  const showTextHeader = drawsTextHeader(settings);

  const visibleItems = invoice.items.slice(0, RULED_ROWS);
  const emptyCount = Math.max(0, RULED_ROWS - visibleItems.length);
  const paymentText = record
    ? "—"
    : invoice.payments.length === 0
      ? "UDHAAR"
      : invoice.payments
          .map((p) => `${p.method} ${formatPKR(p.amountPaisa)}${isBounced(p) ? " (bounced)" : ""}`)
          .join(" + ");

  const img = new ImageResponse(
    (
      <div
        style={{
          width: `${A4_PX_W}px`,
          height: `${A4_PX_H}px`,
          backgroundColor: "#ffffff",
          color: "#111111",
          display: "flex",
          flexDirection: "column",
          position: "relative",
          fontFamily: "sans-serif",
          fontSize: "13px",
        }}
      >
        {artworkDataUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={artworkDataUrl}
            alt=""
            width={A4_PX_W}
            height={A4_PX_H}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: `${A4_PX_W}px`,
              height: `${A4_PX_H}px`,
              objectFit: "fill",
            }}
          />
        ) : null}

        {artworkDataUrl && dateField ? (
          <div
            style={{
              position: "absolute",
              top: `${Math.round((dateField.yMm / A4_HEIGHT_MM) * A4_PX_H)}px`,
              left: `${Math.round((dateField.xMm / A4_WIDTH_MM) * A4_PX_W)}px`,
              fontSize: "12px",
              color: "#111111",
              display: "flex",
            }}
          >
            {fmtDate(invoice.date)}
          </div>
        ) : null}

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            flex: 1,
            paddingTop: `${Math.max(36, padTop)}px`,
            paddingBottom: `${Math.max(36, padBottom)}px`,
            paddingLeft: `${Math.max(36, padSide)}px`,
            paddingRight: `${Math.max(36, padSide)}px`,
          }}
        >
          {/* Header */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-start",
              borderBottom: "1.5px solid #111111",
              paddingBottom: "10px",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column" }}>
              {showTextHeader ? (
                <>
                  <div style={{ fontSize: "20px", fontWeight: 700, color: "#111111" }}>
                    {cleanText(settings.name)}
                  </div>
                  {settings.tagline ? (
                    <div style={{ fontSize: "11px", color: "#666666", marginTop: "2px" }}>
                      {cleanText(settings.tagline)}
                    </div>
                  ) : null}
                  <div style={{ fontSize: "11px", color: "#666666", marginTop: "4px" }}>
                    {cleanText(contactLine(settings))}
                  </div>
                </>
              ) : null}
            </div>
            <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end" }}>
              <div style={{ fontSize: "18px", fontWeight: 700 }}>INVOICE</div>
              <div style={{ fontSize: "14px", fontWeight: 600 }}>#{invoice.number}</div>
              {invoice.isOld && invoice.oldBillNo ? (
                <div style={{ fontSize: "11px", color: "#666666" }}>Old bill no. {invoice.oldBillNo}</div>
              ) : null}
              {!dateField ? (
                <div style={{ fontSize: "11px", color: "#666666", marginTop: "2px" }}>
                  {fmtDate(invoice.date)}
                </div>
              ) : null}
            </div>
          </div>

          {/* Bill to + Payment */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-start",
              marginTop: "12px",
              marginBottom: "12px",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column" }}>
              <div style={{ fontSize: "11px", color: "#666666" }}>Bill to</div>
              <div style={{ fontSize: "14px", fontWeight: 600 }}>{invoice.customer.name}</div>
              {invoice.customer.phone ? (
                <div style={{ fontSize: "11px", color: "#666666" }}>{invoice.customer.phone}</div>
              ) : null}
            </div>
            <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end" }}>
              <div style={{ fontSize: "11px", color: "#666666" }}>Payment</div>
              <div style={{ fontSize: "13px", fontWeight: 600 }}>{paymentText}</div>
            </div>
          </div>

          {/* Void banner */}
          {invoice.status === "VOIDED" ? (
            <div
              style={{
                display: "flex",
                justifyContent: "center",
                border: "1px solid #dc2626",
                backgroundColor: "#fef2f2",
                color: "#b91c1c",
                fontWeight: 700,
                fontSize: "13px",
                padding: "6px 10px",
                marginBottom: "10px",
              }}
            >
              {`VOIDED${invoice.voidReason ? ` — ${invoice.voidReason}` : ""}`}
            </div>
          ) : null}

          {/* Ruled item table */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              borderTop: "1px solid #111111",
              borderBottom: "1px solid #111111",
              flex: 1,
            }}
          >
            {/* Header row */}
            <div
              style={{
                display: "flex",
                borderBottom: "1px solid #111111",
                padding: "6px 4px",
                fontWeight: 700,
                fontSize: "12px",
              }}
            >
              <div style={{ width: "32px", display: "flex" }}>#</div>
              <div style={{ flex: 1, display: "flex" }}>Item</div>
              <div style={{ width: "76px", display: "flex", justifyContent: "flex-end" }}>Qty</div>
              <div style={{ width: "110px", display: "flex", justifyContent: "flex-end" }}>Rate</div>
              <div style={{ width: "118px", display: "flex", justifyContent: "flex-end" }}>Amount</div>
            </div>

            {visibleItems.map((it, idx) => {
              const title = it.product?.name ?? it.description ?? "Item";
              const details = it.product ? cleanText(productDetails(it.product, it.color?.name)) : "";
              return (
                <div
                  key={it.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    borderBottom: "1px solid #cccccc",
                    minHeight: "34px",
                    padding: "4px 4px",
                    fontSize: "12px",
                  }}
                >
                  <div style={{ width: "32px", display: "flex", color: "#444444" }}>{idx + 1}</div>
                  <div style={{ flex: 1, display: "flex", flexWrap: "wrap", paddingRight: "8px" }}>
                    <span style={{ fontWeight: 600 }}>{title}</span>
                    {details ? <span style={{ color: "#666666", marginLeft: "6px" }}>{details}</span> : null}
                    {it.isSample ? <span style={{ color: "#15803d", marginLeft: "6px" }}>(sample)</span> : null}
                  </div>
                  <div style={{ width: "76px", display: "flex", justifyContent: "flex-end" }}>
                    {formatQtyUnit(it.qtyMilli, it.unit)}
                  </div>
                  <div style={{ width: "110px", display: "flex", justifyContent: "flex-end" }}>
                    {it.isSample ? "—" : formatPKR(it.ratePaisa)}
                  </div>
                  <div style={{ width: "118px", display: "flex", justifyContent: "flex-end", fontWeight: 600 }}>
                    {it.isSample ? "Free" : formatPKR(lineTotal(it))}
                  </div>
                </div>
              );
            })}

            {Array.from({ length: emptyCount }).map((_, idx) => (
              <div
                key={`empty-${idx}`}
                style={{
                  display: "flex",
                  borderBottom: idx === emptyCount - 1 ? "none" : "1px solid #d4d4d4",
                  flex: 1,
                  minHeight: "28px",
                }}
              />
            ))}
          </div>

          {invoice.items.length > RULED_ROWS ? (
            <div style={{ fontSize: "11px", color: "#b45309", marginTop: "6px", display: "flex" }}>
              {`Showing first ${RULED_ROWS} of ${invoice.items.length} items. Open the print link for all pages.`}
            </div>
          ) : null}

          {/* Footer / Totals */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-end",
              marginTop: "14px",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", fontSize: "11px", color: "#666666", maxWidth: "360px" }}>
              {invoice.notes ? <div>{`Note: ${invoice.notes}`}</div> : null}
              <div style={{ marginTop: "4px" }}>Thank you for your business.</div>
            </div>
            <div style={{ display: "flex", flexDirection: "column", width: "240px" }}>
              {invoice.discountPaisa > 0 ? (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", padding: "2px 0" }}>
                    <span>Subtotal</span>
                    <span>{formatPKR(subtotal)}</span>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", padding: "2px 0" }}>
                    <span>{`Discount${invoice.discountBps > 0 ? ` (${discountLabel(invoice.discountBps)})` : ""}`}</span>
                    <span>{`− ${formatPKR(invoice.discountPaisa)}`}</span>
                  </div>
                </>
              ) : null}
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  borderTop: "1.5px solid #111111",
                  paddingTop: "5px",
                  marginTop: "3px",
                  fontWeight: 700,
                  fontSize: "14px",
                }}
              >
                <span>Total</span>
                <span>{formatPKR(total)}</span>
              </div>
              {paid > 0 ? (
                <div style={{ display: "flex", justifyContent: "space-between", padding: "2px 0", color: "#444444" }}>
                  <span>{paidLater > 0 ? "Paid at billing" : "Paid"}</span>
                  <span>{formatPKR(paid)}</span>
                </div>
              ) : null}
              {paidLater > 0 ? (
                <div style={{ display: "flex", justifyContent: "space-between", padding: "2px 0", color: "#444444" }}>
                  <span>Paid later</span>
                  <span>{formatPKR(paidLater)}</span>
                </div>
              ) : null}
              {!record && invoice.status === "ACTIVE" ? (
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    borderTop: "1px solid #999999",
                    marginTop: "4px",
                    paddingTop: "4px",
                    fontWeight: 700,
                    color: owing > 0 ? "#b45309" : "#15803d",
                  }}
                >
                  <span>{owing > 0 ? "Balance due" : "Fully paid"}</span>
                  <span>{formatPKR(owing)}</span>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    ),
    {
      width: A4_PX_W,
      height: A4_PX_H,
    }
  );

  const buf = Buffer.from(await img.arrayBuffer());
  return {
    buffer: buf,
    invoiceId: invoice.id,
    number: invoice.number,
    customerName: invoice.customer.name,
    totalFormatted: formatPKR(total),
  };
}

/**
 * Renders a crisp PNG copy of a customer's credit ledger matching `/customers/[id]`
 * (Bills table + Running statement + summary totals).
 */
export async function renderCustomerLedgerPng(opts: {
  customerId: string;
  from?: string;
  to?: string;
  showVoided?: boolean;
}): Promise<{ buffer: Buffer; customerId: string; customerName: string; outstandingFormatted: string; cut: string | null } | null> {
  const [settings, stmt] = await Promise.all([
    getBusinessSettings(),
    buildStatement(opts.customerId, {
      from: opts.from,
      to: opts.to,
      showVoided: opts.showVoided ?? false,
    }),
  ]);
  if (!stmt) return null;

  const bills = stmt.bills.slice(0, 12);
  const rows = stmt.rows.slice(-22);
  const cutBills = stmt.bills.length - bills.length;
  const cutRows = stmt.rows.length - rows.length;
  // The image starts where the last row left out ended, so the balances add up.
  const startBalance = cutRows > 0 ? stmt.rows[cutRows - 1].balance : stmt.opening;
  const width = 820;
  const estHeight = Math.max(
    680,
    250 + (bills.length + 1) * 32 + 56 + (rows.length + 2) * 32 + 120
  );

  const img = new ImageResponse(
    (
      <div
        style={{
          width: `${width}px`,
          height: `${estHeight}px`,
          backgroundColor: "#ffffff",
          color: "#111111",
          display: "flex",
          flexDirection: "column",
          padding: "36px 40px",
          fontFamily: "sans-serif",
          fontSize: "12px",
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            borderBottom: "1.5px solid #e5e7eb",
            paddingBottom: "14px",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column" }}>
            <div style={{ fontSize: "20px", fontWeight: 700 }}>{cleanText(settings.name)}</div>
            {settings.phone ? (
              <div style={{ fontSize: "11px", color: "#666666", marginTop: "2px" }}>{settings.phone}</div>
            ) : null}
          </div>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end" }}>
            <div style={{ fontSize: "15px", fontWeight: 700, letterSpacing: "0.05em" }}>LEDGER</div>
            <div style={{ fontSize: "14px", fontWeight: 600, marginTop: "2px" }}>{stmt.customer.name}</div>
            {stmt.customer.phone ? (
              <div style={{ fontSize: "11px", color: "#666666" }}>{stmt.customer.phone}</div>
            ) : null}
          </div>
        </div>

        {/* Account summary bar */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            backgroundColor: "#f9fafb",
            border: "1px solid #e5e7eb",
            borderRadius: "6px",
            padding: "10px 14px",
            marginTop: "14px",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column" }}>
            <span style={{ fontSize: "10px", color: "#6b7280" }}>OPENING</span>
            <span style={{ fontSize: "13px", fontWeight: 700 }}>{formatPKR(stmt.customer.openingBalancePaisa)}</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column" }}>
            <span style={{ fontSize: "10px", color: "#6b7280" }}>TOTAL BILLED</span>
            <span style={{ fontSize: "13px", fontWeight: 700 }}>{formatPKR(stmt.totals.totalBilled)}</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column" }}>
            <span style={{ fontSize: "10px", color: "#6b7280" }}>RECEIVED</span>
            <span style={{ fontSize: "13px", fontWeight: 700 }}>{formatPKR(stmt.totals.totalReceived)}</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end" }}>
            <span style={{ fontSize: "10px", color: "#6b7280" }}>OUTSTANDING</span>
            <span style={{ fontSize: "15px", fontWeight: 700, color: stmt.totals.outstanding > 0 ? "#b45309" : "#15803d" }}>
              {formatPKR(stmt.totals.outstanding)}
            </span>
          </div>
        </div>

        {/* Bills section */}
        <div style={{ fontSize: "13px", fontWeight: 700, marginTop: "18px", marginBottom: "6px", display: "flex" }}>
          {cutBills > 0 ? `Bills (latest ${bills.length} of ${stmt.bills.length})` : "Bills"}
        </div>
        <div style={{ display: "flex", flexDirection: "column", borderTop: "1px solid #e5e7eb" }}>
          <div
            style={{
              display: "flex",
              padding: "6px 4px",
              borderBottom: "1px solid #d1d5db",
              fontWeight: 700,
              color: "#4b5563",
            }}
          >
            <div style={{ width: "80px", display: "flex" }}>Bill</div>
            <div style={{ width: "120px", display: "flex" }}>Date</div>
            <div style={{ flex: 1, display: "flex", justifyContent: "flex-end" }}>Total</div>
            <div style={{ width: "140px", display: "flex", justifyContent: "flex-end" }}>Paid</div>
            <div style={{ width: "140px", display: "flex", justifyContent: "flex-end" }}>Owing</div>
          </div>
          {bills.map((b) => (
            <div
              key={b.id}
              style={{
                display: "flex",
                padding: "6px 4px",
                borderBottom: "1px solid #f3f4f6",
                alignItems: "center",
              }}
            >
              <div style={{ width: "80px", display: "flex", fontWeight: 600 }}>{`#${b.number}`}</div>
              <div style={{ width: "120px", display: "flex", color: "#4b5563" }}>{fmtShortDate(b.date)}</div>
              <div style={{ flex: 1, display: "flex", justifyContent: "flex-end" }}>{formatPKR(b.total)}</div>
              <div style={{ width: "140px", display: "flex", justifyContent: "flex-end" }}>{formatPKR(b.paid)}</div>
              <div
                style={{
                  width: "140px",
                  display: "flex",
                  justifyContent: "flex-end",
                  fontWeight: 600,
                  color: b.owing > 0 ? "#b45309" : "#15803d",
                }}
              >
                {b.owing > 0 ? formatPKR(b.owing) : "Paid"}
              </div>
            </div>
          ))}
          {stmt.bills.length === 0 ? (
            <div style={{ padding: "10px 4px", color: "#6b7280", display: "flex" }}>No active bills.</div>
          ) : null}
        </div>

        {/* Running statement */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginTop: "20px",
            marginBottom: "6px",
          }}
        >
          <span style={{ fontSize: "13px", fontWeight: 700 }}>Running statement</span>
          <span style={{ fontSize: "11px", color: "#6b7280" }}>
            {cutRows > 0
              ? `Latest ${rows.length} of ${stmt.rows.length} entries${stmt.fromDate || stmt.toDate ? " in this period" : ""}. Open the ledger link for all.`
              : stmt.fromDate || stmt.toDate
                ? "Filtered period"
                : "All transactions"}
          </span>
        </div>
        <div style={{ display: "flex", flexDirection: "column", borderTop: "1px solid #e5e7eb" }}>
          <div
            style={{
              display: "flex",
              padding: "6px 4px",
              borderBottom: "1px solid #d1d5db",
              fontWeight: 700,
              color: "#4b5563",
            }}
          >
            <div style={{ width: "92px", display: "flex" }}>Date</div>
            <div style={{ flex: 1, display: "flex" }}>Detail</div>
            <div style={{ width: "120px", display: "flex", justifyContent: "flex-end" }}>Bill</div>
            <div style={{ width: "120px", display: "flex", justifyContent: "flex-end" }}>Paid</div>
            <div style={{ width: "130px", display: "flex", justifyContent: "flex-end" }}>Balance</div>
          </div>

          <div
            style={{
              display: "flex",
              padding: "6px 4px",
              borderBottom: "1px solid #f3f4f6",
              backgroundColor: "#fafafa",
            }}
          >
            <div style={{ width: "92px", display: "flex", color: "#6b7280" }}>—</div>
            <div style={{ flex: 1, display: "flex", fontWeight: 600 }}>
              {cutRows > 0 ? "Balance brought forward" : "Opening balance"}
            </div>
            <div style={{ width: "120px", display: "flex", justifyContent: "flex-end" }}>—</div>
            <div style={{ width: "120px", display: "flex", justifyContent: "flex-end" }}>—</div>
            <div style={{ width: "130px", display: "flex", justifyContent: "flex-end", fontWeight: 600 }}>
              {formatPKR(startBalance)}
            </div>
          </div>

          {rows.map((r, i) => (
            <div
              key={`${r.kind}-${i}`}
              style={{
                display: "flex",
                padding: "6px 4px",
                borderBottom: "1px solid #f3f4f6",
                color: r.voided ? "#9ca3af" : "#111111",
              }}
            >
              <div style={{ width: "92px", display: "flex", color: "#4b5563" }}>{fmtShortDate(r.date)}</div>
              <div style={{ flex: 1, display: "flex", paddingRight: "6px" }}>{r.kind}</div>
              <div style={{ width: "120px", display: "flex", justifyContent: "flex-end" }}>
                {r.debit > 0 ? formatPKR(r.debit) : "—"}
              </div>
              <div style={{ width: "120px", display: "flex", justifyContent: "flex-end" }}>
                {r.credit > 0 ? formatPKR(r.credit) : "—"}
              </div>
              <div style={{ width: "130px", display: "flex", justifyContent: "flex-end", fontWeight: 600 }}>
                {formatPKR(r.balance)}
              </div>
            </div>
          ))}
        </div>

        <div
          style={{
            marginTop: "auto",
            paddingTop: "14px",
            borderTop: "1px solid #e5e7eb",
            display: "flex",
            justifyContent: "space-between",
            fontSize: "10px",
            color: "#6b7280",
          }}
        >
          <span>{`${cleanText(settings.name)} — Customer Credit Ledger`}</span>
          <span>{`Generated ${fmtDate(new Date())}`}</span>
        </div>
      </div>
    ),
    { width, height: estHeight }
  );

  const buf = Buffer.from(await img.arrayBuffer());
  return {
    buffer: buf,
    customerId: stmt.customer.id,
    customerName: stmt.customer.name,
    outstandingFormatted: formatPKR(stmt.totals.outstanding),
    cut:
      cutBills > 0 || cutRows > 0
        ? `The image shows the latest ${bills.length} of ${stmt.bills.length} bills and ${rows.length} of ${stmt.rows.length} entries. The ledger link has all of them.`
        : null,
  };
}
