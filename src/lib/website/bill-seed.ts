// Starting a bill from a website order: what is still to bill, as the bill form takes it.
import { fromMilli, PIECE, unitOf, type Unit } from "@/lib/qty";
import { colorsOf, type ColorRef } from "@/lib/variants";
import type { BillSeed } from "@/app/(app)/billing/new/billing-builder";
import { lineAmount } from "@/lib/qty";
import { billedByGroup, itemLabel, type Matched, type OrderItem, type TallyBill } from "./tally";

type Product = { id: string; category: { unit: Unit } | null; colors: { color: ColorRef }[] };

export function orderSeed(
  order: { ref: string; items: OrderItem[]; shippingPaisa: number; discountPaisa: number },
  bills: TallyBill[],
  matches: Map<string, Matched>,
  products: Product[], // the ones that can be sold now
  customerId: string,
  today: string
): BillSeed {
  const { groups, deliveryLines } = billedByGroup(order.items, bills, matches);
  const lines: BillSeed["lines"] = [];
  for (const g of groups) {
    let billed = g.billedMilli;
    const product = products.find((p) => p.id === g.productId);
    const colors = product ? colorsOf(product) : [];
    for (const i of g.items) {
      const already = Math.min(billed, i.qty * 1000);
      billed -= already;
      const left = i.qty * 1000 - already;
      if (left <= 0) continue;
      const code = ` (${i.code})`; // how the tally recognises a free-text line later
      lines.push({
        productId: product?.id ?? null,
        colorId: colors.length === 1 ? colors[0].id : null,
        description: product ? null : `${itemLabel(i)} ${i.name}`.trim().slice(0, 120 - code.length) + code,
        unit: (product ? unitOf(product) : PIECE).short,
        qty: fromMilli(left),
        rateRs: i.unitPricePaisa / 100,
        costRs: 0,
        isSample: false,
      });
    }
  }
  const delivery = order.shippingPaisa - deliveryLines.reduce((s, l) => s + lineAmount(l.qtyMilli, l.ratePaisa), 0);
  if (delivery > 0) {
    lines.push({ productId: null, colorId: null, description: "Delivery charge", unit: PIECE.short, qty: 1, rateRs: delivery / 100, costRs: 0, isSample: false });
  }
  const discount = order.discountPaisa - bills.reduce((s, b) => s + (b.status === "VOIDED" ? 0 : b.discountPaisa), 0);
  return { customerId, date: today, lines, payments: [], websiteRef: order.ref, ...(discount > 0 && { discountRs: discount / 100 }) };
}
