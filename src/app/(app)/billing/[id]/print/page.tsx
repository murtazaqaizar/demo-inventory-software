import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { PRODUCT_BRAND } from "@/lib/products";
import { productDetails } from "@/lib/product-label";
import { docTitle } from "@/lib/doc-title";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { formatPKR } from "@/lib/money";
import { formatQtyUnit } from "@/lib/qty";
import { discountLabel, docTotal, getLaterPaidByInvoice, isBounced, lineTotal, sumLines, sumPaid, PAYMENTS_WITH_CHEQUE } from "@/lib/receivables";
import { getBusinessSettings } from "@/lib/settings";
import { contactLine, dateFieldOf, drawsTextHeader } from "@/lib/letterhead";
import { ItemGrid, PagedSheet } from "@/components/paged-sheet";
import { PaperSelect } from "@/components/paper-select";
import { PAPER, chunkRows, parsePaper } from "@/lib/paper";
import { PrintButton } from "@/components/print-button";
import { WhatsAppButton } from "@/components/whatsapp-button";
import { Panel } from "@/components/ui";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const inv = await prisma.invoice.findUnique({ where: { id }, select: { number: true, customer: true } });
  return docTitle("Bill", String(inv?.number ?? ""), inv?.customer);
}

export default async function InvoicePrintPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ paper?: string }>;
}) {
  const user = await requirePage("billing");
  const canOpenAccount = can(user.access, "customers");
  const { id } = await params;
  const { paper: paperParam } = await searchParams;
  const paper = parsePaper(paperParam);
  const { rowsPerPage } = PAPER[paper];

  const settings = await getBusinessSettings();

  const invoice = await prisma.invoice.findUnique({
    where: { id },
    include: { customer: true, items: { include: { product: { include: PRODUCT_BRAND }, color: { select: { name: true } } } }, payments: PAYMENTS_WITH_CHEQUE,
      // Later payments the customer said were for this bill (client request
      // 2026-12-12: "which bill this payment came against").
      allocations: {
        include: { payment: { include: { cheque: { select: { status: true, number: true } } } } },
        orderBy: { payment: { date: "asc" } },
      },
    },
  });
  if (!invoice) notFound();

  // Lines, less the whole-bill discount (shown only when there is one).
  const subtotal = sumLines(invoice.items);
  const total = docTotal(invoice);
  // Fixed lines per sheet; the rest carry on onto the next one.
  const pages = chunkRows(
    invoice.items.map((it, i) => ({ it, n: i + 1 })),
    rowsPerPage,
  );

  // A bounced cheque was never money received — it stays listed but isn't paid.
  const paid = sumPaid(invoice.payments);
  // Paid on the customer's account after the bill was made, applied oldest bill
  // first. A voided bill is not a charge, so nothing is applied to it.
  const paidLater =
    invoice.status === "ACTIVE"
      ? ((await getLaterPaidByInvoice([invoice.customerId])).get(invoice.id) ?? 0)
      : 0;
  // A record-only old bill or a voided bill charges nobody, so it shows no balance.
  const record = invoice.status === "RECORD";
  const owing = invoice.status !== "ACTIVE" ? 0 : total - paid - paidLater;

  // Payments received against this bill, for the panel under the sheet. A
  // reversed payment or bounced cheque is listed but doesn't count, the same
  // rule as the balance above. What "Paid later" holds beyond these came from
  // an advance or a return on the account, which settles the oldest bills first.
  const counts = (pay: { reversedAt: Date | null; cheque: { status: string } | null }) =>
    pay.reversedAt === null && pay.cheque?.status !== "BOUNCED";
  const linkedPaid =
    invoice.status === "ACTIVE" ? invoice.allocations.reduce((s, a) => s + (counts(a.payment) ? a.amountPaisa : 0), 0) : 0;
  const fromAccount = Math.max(0, paidLater - linkedPaid);
  const method = (m: string) => m.charAt(0) + m.slice(1).toLowerCase().replace(/_/g, " ");
  const shortDate = (d: Date) => d.toLocaleDateString("en-PK");

  const waText = `Assalam-o-Alaikum ${invoice.customer.name}, here is your invoice #${invoice.number} from ${settings.name} for ${formatPKR(total)}${
    owing > 0 ? ` (balance ${formatPKR(owing)})` : ""
  }. JazakAllah.`;

  return (
    <div>
      <div className="no-print mb-4 flex items-center justify-between gap-2">
        <a href="/billing" className="text-sm text-ink-muted underline hover:text-ink">
          ← Back to billing
        </a>
        <div className="flex items-center gap-2">
          <PaperSelect value={paper} explicit={paperParam !== undefined} />
          <WhatsAppButton phone={invoice.customer.phone} text={waText} />
          <PrintButton label="Print / Save as PDF" />
        </div>
      </div>

      <PagedSheet
        settings={settings}
        paper={paper}
        documentDate={invoice.date}
        pages={pages.map((lines, i) => {
          const first = i === 0;
          const last = i === pages.length - 1;
          return (
            <>
              {/* Header — repeated on every sheet so a loose page still says whose bill it is */}
              <div className="flex items-start justify-between border-b border-black pb-2">
                {drawsTextHeader(settings) ? (
                  <div>
                    <h1 className="text-xl font-bold">{settings.name}</h1>
                    <p className="text-xs text-ink-muted">{settings.tagline}</p>
                    <p className="mt-1 text-xs text-ink-muted">{contactLine(settings)}</p>
                  </div>
                ) : (
                  // The letterhead already carries the shop name; printing it
                  // twice looks like a mistake. The spacer keeps the layout.
                  <div />
                )}
                <div className="text-right">
                  <p className="text-lg font-semibold leading-tight">INVOICE</p>
                  <p>#{invoice.number}</p>
                  {invoice.isOld && invoice.oldBillNo && (
                    <p className="text-xs text-ink-muted">Old bill no. {invoice.oldBillNo}</p>
                  )}
                  {/* The letterhead has its own Date rule; printing a second date
                      here would just contradict it. */}
                  {!dateFieldOf(settings) && (
                    <p className="text-xs text-ink-muted">
                      {invoice.date.toLocaleDateString("en-PK", { year: "numeric", month: "short", day: "numeric" })}
                    </p>
                  )}
                  {pages.length > 1 && (
                    <p className="text-xs text-ink-muted">
                      Page {i + 1} of {pages.length}
                    </p>
                  )}
                </div>
              </div>

              {first && (
                <div className="mt-2 flex justify-between">
                  <div>
                    <p className="text-ink-muted">Bill to</p>
                    <p className="font-medium">{invoice.customer.name}</p>
                    {invoice.customer.phone && <p className="text-ink-muted">{invoice.customer.phone}</p>}
                  </div>
                  <div className="text-right">
                    <p className="text-ink-muted">Payment</p>
                    {record ? (
                      <p className="font-medium">—</p>
                    ) : invoice.payments.length === 0 ? (
                      <p className="font-medium">UDHAAR</p>
                    ) : (
                      invoice.payments.map((p) => (
                        <p key={p.id} className={`font-medium ${isBounced(p) ? "text-bad line-through" : ""}`}>
                          {p.method} {formatPKR(p.amountPaisa)}
                          {isBounced(p) && <span className="ml-1 text-xs no-underline">(bounced)</span>}
                        </p>
                      ))
                    )}
                  </div>
                </div>
              )}

              {invoice.status === "VOIDED" && (
                <p className="mt-2 border border-bad/40 bg-bad-soft px-3 py-1 text-center font-bold tracking-widest text-bad">
                  VOIDED{invoice.voidReason ? ` — ${invoice.voidReason}` : ""}
                </p>
              )}

              <ItemGrid
                columns="1.5rem minmax(0,1fr) auto auto auto"
                header={["#", "Item", "Qty", "Rate", "Amount"]}
                rowCount={rowsPerPage}
                rows={lines.map(({ it, n }) => [
                  n,
                  <>
                    <span className="font-medium">{it.product?.name ?? it.description}</span>{" "}
                    {it.product && (
                      <span className="text-ink-muted">
                        {productDetails(it.product, it.color?.name)}
                      </span>
                    )}
                    {it.isSample && <span className="ml-1 text-xs font-medium text-ok">(free sample)</span>}
                  </>,
                  formatQtyUnit(it.qtyMilli, it.unit),
                  it.isSample ? "—" : formatPKR(it.ratePaisa),
                  it.isSample ? "Free" : formatPKR(lineTotal(it)),
                ])}
              />

              {last ? (
                <>
                  <div className="mt-2 flex items-end justify-between gap-4">
                    <div className="min-w-0 text-xs text-ink-muted">
                      {invoice.notes && <p>Note: {invoice.notes}</p>}
                      <p className="mt-1">Thank you for your business.</p>
                    </div>
                    <div className="w-56 shrink-0 space-y-0.5">
                      {invoice.discountPaisa > 0 && (
                        <>
                          <div className="flex justify-between border-t border-black pt-1">
                            <span>Subtotal</span>
                            <span>{formatPKR(subtotal)}</span>
                          </div>
                          <div className="flex justify-between">
                            <span>Discount{invoice.discountBps > 0 && ` (${discountLabel(invoice.discountBps)})`}</span>
                            <span>− {formatPKR(invoice.discountPaisa)}</span>
                          </div>
                        </>
                      )}
                      <div className="flex justify-between border-t border-black pt-1 font-semibold">
                        <span>Total</span>
                        <span>{formatPKR(total)}</span>
                      </div>
                      {paid > 0 && (
                        <div className="flex justify-between text-ink-muted">
                          <span>{paidLater > 0 ? "Paid at billing" : "Paid"}</span>
                          <span>{formatPKR(paid)}</span>
                        </div>
                      )}
                      {paidLater > 0 && (
                        <div className="flex justify-between text-ink-muted">
                          <span>Paid later</span>
                          <span>{formatPKR(paidLater)}</span>
                        </div>
                      )}
                      {owing <= 0 && paidLater > 0 && (
                        <div className="flex justify-between font-semibold">
                          <span>Balance</span>
                          <span>Fully paid</span>
                        </div>
                      )}
                      {owing > 0 && (
                        <div className="flex justify-between font-semibold">
                          <span>Balance (udhaar)</span>
                          <span>{formatPKR(owing)}</span>
                        </div>
                      )}
                    </div>
                  </div>
                </>
              ) : (
                <p className="mt-2 text-right text-xs italic text-ink-muted">Continued on next page…</p>
              )}
            </>
          );
        })}
      />

      {/* Voided and record-only bills charge nobody, so nothing is owed on them. */}
      {invoice.status === "ACTIVE" && (
        <div id="payments" className="no-print mt-6">
          <Panel>
            <div className="px-4 py-4 md:px-6">
              <h2 className="text-sm font-semibold text-ink">Payments received against this bill</h2>
              <p className="mt-0.5 text-[13px] text-ink-muted">
                Shown here only — the printed bill shows the totals.
                {canOpenAccount && (
                  <>
                    {" "}
                    <Link href={`/customers/${invoice.customerId}`} className="text-accent hover:underline">
                      {invoice.customer.name}&rsquo;s account
                    </Link>{" "}
                    has every payment.
                  </>
                )}
              </p>
              {invoice.payments.length === 0 && invoice.allocations.length === 0 && fromAccount === 0 ? (
                <p className="mt-3 text-[15px] text-ink-muted">Nothing received against this bill yet.</p>
              ) : (
                <table className="mt-3 w-full text-[14px]">
                  <thead>
                    <tr className="text-left text-[12px] text-ink-muted">
                      <th className="py-1 pr-3 font-medium">Date</th>
                      <th className="py-1 pr-3 font-medium">How</th>
                      <th className="py-1 pr-3 font-medium">Details</th>
                      <th className="py-1 text-right font-medium">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {invoice.payments.map((p) => (
                      <tr key={p.id} className={isBounced(p) ? "text-ink-muted line-through" : ""}>
                        <td className="py-1.5 pr-3 whitespace-nowrap">{shortDate(invoice.date)}</td>
                        <td className="py-1.5 pr-3">{method(p.method)}</td>
                        <td className="py-1.5 pr-3">
                          Paid when the bill was made
                          {p.cheque && ` · cheque ${p.cheque.number}`}
                          {isBounced(p) && " · bounced"}
                        </td>
                        <td className="py-1.5 text-right font-mono">{formatPKR(p.amountPaisa)}</td>
                      </tr>
                    ))}
                    {invoice.allocations.map((a) => {
                      const ok = counts(a.payment);
                      return (
                        <tr key={a.id} className={ok ? "" : "text-ink-muted line-through"}>
                          <td className="py-1.5 pr-3 whitespace-nowrap">{shortDate(a.payment.date)}</td>
                          <td className="py-1.5 pr-3">{method(a.payment.method)}</td>
                          <td className="py-1.5 pr-3">
                            Payment received for this bill
                            {a.payment.amountPaisa !== a.amountPaisa && ` (part of ${formatPKR(a.payment.amountPaisa)})`}
                            {a.payment.cheque && ` · cheque ${a.payment.cheque.number}`}
                            {a.payment.note && a.payment.note !== "Payment received" && ` · ${a.payment.note}`}
                            {a.payment.reversedAt && " · reversed"}
                            {a.payment.cheque?.status === "BOUNCED" && " · bounced"}
                          </td>
                          <td className="py-1.5 text-right font-mono">{formatPKR(a.amountPaisa)}</td>
                        </tr>
                      );
                    })}
                    {fromAccount > 0 && (
                      <tr>
                        <td className="py-1.5 pr-3 text-ink-muted">—</td>
                        <td className="py-1.5 pr-3 text-ink-muted">Account</td>
                        <td className="py-1.5 pr-3">From an advance or return on the account (settles the oldest bills first)</td>
                        <td className="py-1.5 text-right font-mono">{formatPKR(fromAccount)}</td>
                      </tr>
                    )}
                  </tbody>
                  <tfoot>
                    <tr className="font-semibold">
                      <td colSpan={3} className="pt-2">
                        {owing > 0 ? "Still owing" : "Fully paid"}
                      </td>
                      <td className="pt-2 text-right font-mono">{owing > 0 ? formatPKR(owing) : formatPKR(paid + paidLater)}</td>
                    </tr>
                  </tfoot>
                </table>
              )}
            </div>
          </Panel>
        </div>
      )}
    </div>
  );
}
