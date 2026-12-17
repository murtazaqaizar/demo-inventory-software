"use client";

// Paying a supplier against credit purchases, and taking a purchase back off a
// payment (client request 2026-12-08). Widgets: src/components/pay-against.tsx.

import { LinkedDocRow, PayAgainst, type OpenDoc } from "@/components/pay-against";
import { recordSupplierPayment, removePurchaseFromSupplierPayment } from "../actions";
import type { AccountOption } from "@/lib/money-accounts";

const METHODS = [
  { value: "CASH", label: "Cash" },
  { value: "BANK", label: "Bank" },
];

export function PaySupplier({ supplierId, purchases, accounts = [] }: { supplierId: string; purchases: OpenDoc[]; accounts?: AccountOption[] }) {
  return (
    <PayAgainst
      hidden={{ supplierId }}
      docs={purchases}
      fieldPrefix="purchase_"
      docWord="purchase"
      methods={METHODS}
      accounts={accounts}
      accountKinds={{ CASH: "CASH", BANK: "BANK" }}
      accountLabel="Paid from"
      submitLabel="Record payment"
      action={recordSupplierPayment}
    />
  );
}

export function LinkedPurchaseRow({
  allocationId,
  purchaseNo,
  amountPaisa,
  canRemove,
  canReduce,
}: {
  allocationId: string;
  purchaseNo: number;
  amountPaisa: number;
  canRemove: boolean;
  canReduce: boolean;
}) {
  return (
    <LinkedDocRow
      allocationId={allocationId}
      label={`Purchase #${purchaseNo}`}
      amountPaisa={amountPaisa}
      canRemove={canRemove}
      canReduce={canReduce}
      remove={removePurchaseFromSupplierPayment}
    />
  );
}
