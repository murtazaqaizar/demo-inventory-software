import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requirePage } from "@/lib/guards";
import { can } from "@/lib/permissions";
import { getSupplierBalances } from "@/lib/suppliers";
import { formatPKR } from "@/lib/money";
import {
  Badge,
  EmptyState,
  Panel,
  PageHeader,
  RowMenu,
  rowClass,
  tableClass,
  tdClass,
  tdNumClass,
  thClass,
  thNumClass,
} from "@/components/ui";
import { DeleteButton } from "@/components/delete-button";
import { AddSupplier, RestoreSupplier, SupplierPayment } from "./supplier-forms";
import { deleteSupplier } from "./actions";

export default async function SuppliersPage({
  searchParams,
}: {
  searchParams: Promise<{ show?: string }>;
}) {
  const user = await requirePage("suppliers"); // money side: owner, or staff ticked for it
  const canEdit = can(user.access, "supplierEdit");
  const canPay = can(user.access, "supplierPay");
  const canDelete = can(user.access, "supplierDelete");

  const sp = await searchParams;
  const showHidden = sp.show === "hidden";

  const [suppliers, hiddenCount] = await Promise.all([
    prisma.supplier.findMany({ where: { active: !showHidden }, orderBy: { name: "asc" } }),
    prisma.supplier.count({ where: { active: false } }),
  ]);
  const balances = await getSupplierBalances();
  // A supplier paid more than they billed holds an advance (negative balance).
  // Keep it out of what we owe so it does not hide other suppliers' payables.
  let totalPayable = 0;
  let totalAdvance = 0;
  const listed = new Set(suppliers.map((s) => s.id));
  let notListed = 0; // owed to suppliers on the other (hidden / active) list
  // Every supplier, hidden ones too: hiding one does not pay them.
  for (const [id, bal] of balances) {
    if (bal > 0) totalPayable += bal;
    else totalAdvance -= bal;
    if (bal > 0 && !listed.has(id)) notListed += bal;
  }

  return (
    <div>
      <PageHeader
        title="Suppliers (Payables)"
        description="What you owe each local credit supplier. Payments reduce the balance."
        action={
          (hiddenCount > 0 || showHidden) && (
            <Link
              href={showHidden ? "/suppliers" : "/suppliers?show=hidden"}
              className="text-[15px] font-medium text-accent hover:underline"
            >
              {showHidden ? "← Back to active suppliers" : `Show hidden (${hiddenCount})`}
            </Link>
          )
        }
      />

      {canEdit && (
        <div className="mb-6">
          <AddSupplier />
        </div>
      )}

      {showHidden && (
        <p className="mb-4 max-w-[72ch] text-[15px] text-ink-muted">
          These suppliers were hidden (they had purchases or payments). Their history is
          intact.{canDelete && " Restore any of them below."}
        </p>
      )}

      <Panel>
        {suppliers.length === 0 ? (
          <EmptyState>{showHidden ? "No hidden suppliers." : "No suppliers yet."}</EmptyState>
        ) : (
          <div className="tablewrap">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Supplier</th>
                  <th className={thClass}>Phone</th>
                  <th className={thNumClass}>Payable</th>
                  <th className={thClass}>Status</th>
                  {canPay && <th className={thClass}>Record payment</th>}
                  <th className={thClass} />
                </tr>
              </thead>
              <tbody>
                {suppliers.map((s) => {
                  const bal = balances.get(s.id) ?? 0;
                  return (
                    <tr key={s.id} className={rowClass}>
                      <td className={`${tdClass} font-medium text-ink`} data-label="Supplier">
                        <Link href={`/suppliers/${s.id}`} className="underline-offset-2 hover:underline">
                          {s.name}
                        </Link>
                      </td>
                      <td className={`${tdClass} font-mono text-ink-muted`} data-label="Phone">
                        {s.phone ?? "—"}
                      </td>
                      <td className={tdNumClass} data-label="Payable">
                        <span className={bal > 0 ? "font-semibold text-ink" : "text-ink-muted"}>
                          {bal > 0 ? formatPKR(bal) : bal < 0 ? `${formatPKR(-bal)} advance` : "—"}
                        </span>
                      </td>
                      <td className={tdClass} data-label="Status">
                        {bal > 0 ? (
                          <Badge tone="amber">Payable</Badge>
                        ) : bal < 0 ? (
                          <Badge tone="neutral">Advance paid</Badge>
                        ) : (
                          <Badge tone="green">Settled</Badge>
                        )}
                      </td>
                      {canPay && (
                        <td className={tdClass} data-label="Payment">
                          {showHidden ? "—" : <SupplierPayment supplierId={s.id} />}
                        </td>
                      )}
                      <td className={`${tdClass} text-right`} data-label="Actions">
                        <RowMenu>
                          {showHidden ? (
                            <>
                              <Link href={`/suppliers/${s.id}`}>Statement</Link>
                              {canDelete && <RestoreSupplier supplierId={s.id} />}
                            </>
                          ) : (
                            <>
                              <Link href={`/suppliers/${s.id}`}>{canPay ? "Statement / pay against purchases" : "Statement"}</Link>
                              {canEdit && <Link href={`/suppliers/${s.id}/edit`}>Edit supplier</Link>}
                              {canDelete && (
                                <DeleteButton
                                  action={deleteSupplier}
                                  hidden={{ supplierId: s.id }}
                                  label="Delete / hide"
                                />
                              )}
                            </>
                          )}
                        </RowMenu>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td
                    className="border-t border-line-strong bg-surface-alt px-4 py-3 text-[13px] font-semibold uppercase tracking-[0.08em] text-ink-muted"
                    colSpan={2}
                  >
                    Total payable
                  </td>
                  <td
                    className="border-t border-line-strong bg-surface-alt px-4 py-3 font-mono font-semibold text-ink" data-label="Total payable"
                    colSpan={canPay ? 4 : 3}
                  >
                    {formatPKR(totalPayable)}
                    {notListed > 0 && (
                      <span className="ml-2 font-normal text-ink-muted">
                        · {formatPKR(notListed)} of it to {showHidden ? "active" : "hidden"} suppliers
                      </span>
                    )}
                    {totalAdvance > 0 && (
                      <span className="ml-2 font-normal text-ink-muted">· advances paid {formatPKR(totalAdvance)}</span>
                    )}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
