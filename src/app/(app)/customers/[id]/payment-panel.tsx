"use client";

// Receiving money against bills, and taking a bill back off a payment
// (client request 2026-12-08). The widgets live in src/components/pay-against.tsx.

import { AdvanceRow, LinkedDocRow, PayAgainst, type OpenDoc } from "@/components/pay-against";
import { addBillToPayment, recordCustomerPayment, removeBillFromPayment } from "../actions";
import type { AccountOption } from "@/lib/money-accounts";

const METHODS = [
  { value: "CASH", label: "Cash" },
  { value: "ONLINE", label: "Online" },
  { value: "CHEQUE", label: "Cheque" },
];

export function ReceivePayment({ customerId, bills, accounts = [] }: { customerId: string; bills: OpenDoc[]; accounts?: AccountOption[] }) {
  return (
    <PayAgainst
      hidden={{ customerId }}
      docs={bills}
      fieldPrefix="bill_"
      docWord="bill"
      methods={METHODS}
      chequeMethod="CHEQUE"
      accounts={accounts}
      accountKinds={{ CASH: "CASH", ONLINE: "BANK" }}
      accountLabel="Received into"
      submitLabel="Record payment"
      action={recordCustomerPayment}
    />
  );
}

export function LinkedBillRow({
  allocationId,
  billNo,
  amountPaisa,
  canRemove,
  canReduce,
  reduceNote,
}: {
  allocationId: string;
  billNo: number;
  amountPaisa: number;
  canRemove: boolean;
  canReduce: boolean;
  reduceNote?: string;
}) {
  return (
    <LinkedDocRow
      allocationId={allocationId}
      label={`Bill #${billNo}`}
      amountPaisa={amountPaisa}
      canRemove={canRemove}
      canReduce={canReduce}
      reduceNote={reduceNote}
      remove={removeBillFromPayment}
    />
  );
}

export function AdvanceBillRow({
  canLink,
  paymentId,
  advancePaisa,
  bills,
}: {
  canLink: boolean;
  paymentId: string;
  advancePaisa: number;
  bills: OpenDoc[];
}) {
  return <AdvanceRow canLink={canLink} paymentId={paymentId} advancePaisa={advancePaisa} docs={bills} docWord="bill" link={addBillToPayment} />;
}
