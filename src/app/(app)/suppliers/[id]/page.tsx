import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { docTitle } from "@/lib/doc-title";
import { formatPKR } from "@/lib/money";
import { getAccountOptions } from "@/lib/money-accounts";
import { getCreditPurchases } from "@/lib/suppliers";
import { getBusinessSettings } from "@/lib/settings";
import { drawsTextHeader } from "@/lib/letterhead";
import { PrintSheet } from "@/components/print-sheet";
import { PrintButton } from "@/components/print-button";
import { Badge, Button, PageHeader, Panel, Rail, RailBlock, RailStat } from "@/components/ui";
import { LinkedPurchaseRow, PaySupplier } from "./pay-panel";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const s = await prisma.supplier.findUnique({ where: { id }, select: { name: true } });
  return docTitle("Supplier statement", "", s);
}

// One supplier's account (client request 2026-12-08): every credit purchase
// with what is paid and owing, every payment (cash or bank, and which
// purchases it covered), and a running balance. Printable.
export default async function SupplierStatementPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePage("suppliers");
  const { id } = await params;

  const supplier = await prisma.supplier.findUnique({ where: { id } });
  if (!supplier) notFound();

  const [settings, entries, purchases] = await Promise.all([
    getBusinessSettings(),
    prisma.supplierLedgerEntry.findMany({
      where: { supplierId: id },
      include: {
        purchase: { select: { id: true, number: true } },
        allocations: { include: { purchase: { select: { number: true } } }, orderBy: { createdAt: "asc" } },
      },
      orderBy: [{ date: "asc" }, { id: "asc" }],
    }),
    getCreditPurchases(id),
  ]);

  type Row = { id: string; date: Date; detail: string; charge: number; paid: number; balance: number };
  const rows: Row[] = [];
  let running = 0;
  for (const e of entries) {
    const charge = e.direction === "CHARGE" ? e.amountPaisa : 0;
    const paid = e.direction === "PAYMENT" ? e.amountPaisa : 0;
    running += charge - paid;
    const detail =
      e.direction === "CHARGE"
        ? e.purchase
          ? e.amountPaisa < 0
            ? `Purchase #${e.purchase.number} voided — charge reversed`
            : `Purchase #${e.purchase.number} (on credit)`
          : e.note || "Charge"
        : `Payment (${e.method === "BANK" ? "bank" : "cash"})` +
          (e.allocations.length ? ` — purchase ${e.allocations.map((a) => `#${a.purchase.number}`).join(", ")}` : "") +
          (e.note && e.note !== "Payment" ? ` · ${e.note}` : "");
    rows.push({ id: e.id, date: e.date, detail, charge, paid, balance: running });
  }
  const payable = running;
  const charged = entries.filter((e) => e.direction === "CHARGE").reduce((s, e) => s + e.amountPaisa, 0);
  const paidTotal = charged - payable;
  const payments = entries.filter((e) => e.direction === "PAYMENT").reverse();
  const canPay = can(user.access, "supplierPay");
  const canReduce = can(user.access, "cashBank");
  const openPurchases = purchases
    .filter((p) => p.owingPaisa > 0)
    .map((p) => ({ id: p.id, number: p.number, date: p.date.toLocaleDateString("en-PK"), owingPaisa: p.owingPaisa }));

  return (
    <div>
      <PageHeader
        title={supplier.name}
        description={[supplier.phone, "Supplier statement"].filter(Boolean).join(" · ")}
        action={
          <div className="no-print flex flex-wrap gap-2.5">
            {can(user.access, "supplierEdit") && (
              <Link href={`/suppliers/${supplier.id}/edit`}>
                <Button variant="secondary">Edit supplier</Button>
              </Link>
            )}
            <PrintButton label="Print / PDF" />
          </div>
        }
      />

      <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
        <div className="min-w-0 flex-1">
          <PrintSheet settings={settings} documentDate={new Date()}>
            <div className="flex items-start justify-between border-b border-line-strong pb-4">
              {drawsTextHeader(settings) ? (
                <div>
                  <h1 className="text-xl font-bold">{settings.name}</h1>
                  <p className="text-xs text-ink-muted">{settings.phone}</p>
                </div>
              ) : (
                <div />
              )}
              <div className="text-right">
                <p className="text-lg font-semibold">SUPPLIER LEDGER</p>
                <p className="text-sm">{supplier.name}</p>
                {supplier.phone && <p className="text-xs text-ink-muted">{supplier.phone}</p>}
              </div>
            </div>

            <h2 className="mt-6 text-sm font-semibold text-ink">Credit purchases</h2>
            {purchases.length === 0 ? (
              <p className="mt-1 text-sm text-ink-muted">No credit purchases.</p>
            ) : (
              <table className="rtable mt-2 w-full text-[15px]">
                <thead>
                  <tr className="border-b border-line-strong text-left text-ink-muted">
                    <th className="h-11 py-2.5">Purchase</th>
                    <th className="h-11 py-2.5">Date</th>
                    <th className="h-11 py-2.5 text-right font-mono">Total</th>
                    <th className="h-11 py-2.5 text-right font-mono">Paid</th>
                    <th className="h-11 py-2.5 text-right font-mono">Owing</th>
                  </tr>
                </thead>
                <tbody>
                  {[...purchases].reverse().map((p) => (
                    <tr key={p.id} className="border-b border-line">
                      <td className="h-11 py-2.5" data-label="Purchase">
                        <Link href={`/purchases/${p.id}`} className="text-ink-muted underline hover:text-ink">
                          #{p.number}
                        </Link>
                      </td>
                      <td className="h-11 py-2.5 text-ink-muted" data-label="Date">{p.date.toLocaleDateString("en-PK")}</td>
                      <td className="h-11 py-2.5 text-right font-mono" data-label="Total">{formatPKR(p.chargePaisa)}</td>
                      <td className="h-11 py-2.5 text-right font-mono text-ink-muted" data-label="Paid">{formatPKR(p.paidPaisa)}</td>
                      <td className="h-11 py-2.5 text-right font-mono" data-label="Owing">
                        {p.voided ? (
                          <Badge tone="red">Voided</Badge>
                        ) : p.owingPaisa > 0 ? (
                          <span className="font-medium text-warn">{formatPKR(p.owingPaisa)}</span>
                        ) : (
                          <Badge tone="green">Paid</Badge>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <h2 className="mt-6 text-sm font-semibold text-ink">Running statement</h2>
            <table className="rtable mt-2 w-full text-[15px]">
              <thead>
                <tr className="border-b border-line-strong text-left text-ink-muted">
                  <th className="h-11 py-2.5">Date</th>
                  <th className="h-11 py-2.5">Detail</th>
                  <th className="h-11 py-2.5 text-right font-mono">Bought</th>
                  <th className="h-11 py-2.5 text-right font-mono">Paid</th>
                  <th className="h-11 py-2.5 text-right font-mono">Balance</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-3 text-ink-muted">Nothing yet.</td>
                  </tr>
                )}
                {rows.map((r) => (
                  <tr key={r.id} className="border-b border-line">
                    <td className="h-11 py-2.5 text-ink-muted" data-label="Date">{r.date.toLocaleDateString("en-PK")}</td>
                    <td className="h-11 py-2.5" data-label="Detail">{r.detail}</td>
                    <td className="h-11 py-2.5 text-right font-mono" data-label="Bought">{r.charge ? formatPKR(r.charge) : "—"}</td>
                    <td className="h-11 py-2.5 text-right font-mono" data-label="Paid">{r.paid ? formatPKR(r.paid) : "—"}</td>
                    <td className="h-11 py-2.5 text-right font-mono" data-label="Balance">{formatPKR(r.balance)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-line-strong font-semibold">
                  <td className="h-11 py-2.5" colSpan={4}>
                    Balance owed
                  </td>
                  <td className="h-11 py-2.5 text-right font-mono">{formatPKR(payable)}</td>
                </tr>
              </tfoot>
            </table>
          </PrintSheet>

          {payments.length > 0 && (
            <div className="no-print mt-6">
              <Panel>
                <div className="px-4 py-4 md:px-6">
                  <h2 className="text-sm font-semibold text-ink">Payments made</h2>
                  <p className="mt-0.5 text-[13px] text-ink-muted">
                    Which purchases each payment covered. Money not against a purchase is an advance and settles the oldest purchases.
                  </p>
                  <ul className="mt-3 divide-y divide-line">
                    {payments.map((p) => {
                      const linked = p.allocations.reduce((s, a) => s + a.amountPaisa, 0);
                      return (
                        <li key={p.id} className="py-3 text-[15px]">
                          <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <span>
                              {p.date.toLocaleDateString("en-PK")} · {p.method === "BANK" ? "bank" : "cash"}
                              {p.note && p.note !== "Payment" && <span className="text-ink-muted"> · {p.note}</span>}
                            </span>
                            <span className="font-mono font-medium">{formatPKR(p.amountPaisa)}</span>
                          </div>
                          <ul className="mt-1 space-y-1 pl-3 text-[14px]">
                            {p.allocations.map((a) => (
                              <li key={a.id}>
                                <LinkedPurchaseRow
                                  allocationId={a.id}
                                  purchaseNo={a.purchase.number}
                                  amountPaisa={a.amountPaisa}
                                  canRemove={canPay}
                                  canReduce={canReduce}
                                />
                              </li>
                            ))}
                            {p.amountPaisa > linked && (
                              <li className="flex justify-between text-ink-muted">
                                <span>Advance (not against a purchase)</span>
                                <span className="font-mono">{formatPKR(p.amountPaisa - linked)}</span>
                              </li>
                            )}
                          </ul>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </Panel>
            </div>
          )}
        </div>

        <Rail>
          <RailBlock title="Payable">
            <p className="font-mono text-[30px] font-semibold leading-tight tracking-[-0.01em] text-ink">
              {formatPKR(payable)}
            </p>
            {payable < 0 && <p className="mt-1 text-[13px] text-ink-muted">Paid in advance</p>}
          </RailBlock>
          {supplier.active && canPay && (
            <RailBlock title="Pay supplier">
              <PaySupplier supplierId={supplier.id} purchases={openPurchases} accounts={await getAccountOptions()} />
            </RailBlock>
          )}
          <RailBlock title="Account">
            <RailStat label="Bought on credit" value={formatPKR(charged)} />
            <RailStat label="Paid" value={formatPKR(paidTotal)} />
            {supplier.phone && <RailStat label="Phone" value={supplier.phone} />}
          </RailBlock>
          <Link href="/suppliers" className="no-print text-[13px] font-medium text-accent hover:underline">
            ← Back to suppliers
          </Link>
        </Rail>
      </div>
    </div>
  );
}
