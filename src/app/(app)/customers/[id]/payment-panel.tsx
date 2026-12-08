"use client";

// Receiving money against bills, and taking a bill back off a payment
// (client request 2026-12-08). The widgets live in src/components/pay-against.tsx.

import { LinkedDocRow, PayAgainst, type OpenDoc } from "@/components/pay-against";
import { recordCustomerPayment, removeBillFromPayment } from "../actions";

const METHODS = [
  { value: "CASH", label: "Cash" },
  { value: "ONLINE", label: "Online" },
  { value: "CHEQUE", label: "Cheque" },
];

export function ReceivePayment({ customerId, bills }: { customerId: string; bills: OpenDoc[] }) {
  return (
    <PayAgainst
      hidden={{ customerId }}
      docs={bills}
      fieldPrefix="bill_"
      docWord="bill"
      methods={METHODS}
      chequeMethod="CHEQUE"
      submitLabel="Record payment"
      action={recordCustomerPayment}
    />
  );
}

export function LinkedBillRow({
  allocationId,
  billNo,
  amountPaisa,
  canReduce,
  reduceNote,
}: {
  allocationId: string;
  billNo: number;
  amountPaisa: number;
  canReduce: boolean;
  reduceNote?: string;
}) {
  return (
    <LinkedDocRow
      allocationId={allocationId}
      label={`Bill #${billNo}`}
      amountPaisa={amountPaisa}
      canReduce={canReduce}
      reduceNote={reduceNote}
      remove={removeBillFromPayment}
    />
  );
}
