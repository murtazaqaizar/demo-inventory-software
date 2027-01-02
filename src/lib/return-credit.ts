// What a return against a bill gives back, to the paisa. Pure, so the return form
// shows the same total the server saves. Safe to import from client components.
//
// A bill's discount rarely divides evenly: 3 pieces charged Rs 1,000 are Rs 333.33
// each, and 3 x 333.33 is Rs 999.99. So a line at the bill's own rate is credited by
// its share of what the bill charged, and the shares add up to exactly that. Lines
// are stored as quantity x rate, so an uneven amount is saved as two rates a paisa
// apart (2 at 333.33 and 1 at 333.34) and every total still adds up from the lines.

import { formatPKR } from "@/lib/money";
import { MILLI, lineAmount } from "@/lib/qty";

/** How a custom item's name is matched to the one on the bill. */
export const itemKey = (description: string) => description.trim().toLowerCase();

/** What a line is counted under: its product, or a custom item's name. */
export const lineKey = (l: { productId?: string | null; description?: string | null }) => l.productId || `custom:${itemKey(l.description ?? "")}`;

type Priced = { qtyMilli: number; ratePaisa: number };
type Goods = {
  /** What was sold, by the rate on the bill. `chargedPaisa` is after the discount. */
  sold: { ratePaisa: number; qtyMilli: number; chargedPaisa: number }[];
  samplesMilli: number;
  /** What earlier returns against the bill brought back. */
  back: Priced[];
};
/** One bill's goods by lineKey, and its totals. */
export type BillCredit = { number: number; chargedPaisa: number; givenPaisa: number; goods: Record<string, Goods> };

/** a * b / c, rounded, without running out of digits on a big bill. */
const share = (a: number, b: number, c: number) => Number((BigInt(a) * BigInt(b) * BigInt(2) + BigInt(c)) / (BigInt(c) * BigInt(2)));

export function billCredit(
  bill: {
    number: number;
    discountPaisa: number;
    items: (Priced & { id: string; productId: string | null; description: string | null; isSample: boolean })[];
  },
  back: (Priced & { productId: string | null; description: string | null })[]
): BillCredit {
  const goods: Record<string, Goods> = {};
  const at = (key: string) => (goods[key] ??= { sold: [], samplesMilli: 0, back: [] });
  const before = bill.items.reduce((s, i) => s + (i.isSample ? 0 : lineAmount(i.qtyMilli, i.ratePaisa)), 0);
  // The discount is shared out as the reports do it (INVOICE_ITEMS_NET): on the
  // running total, so the shares add up to exactly the discount.
  let run = 0;
  for (const i of [...bill.items].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const g = at(lineKey(i));
    if (i.isSample) {
      g.samplesMilli += i.qtyMilli;
      continue;
    }
    const amount = lineAmount(i.qtyMilli, i.ratePaisa);
    const off = before > 0 ? share(bill.discountPaisa, run + amount, before) - share(bill.discountPaisa, run, before) : 0;
    run += amount;
    const same = g.sold.find((s) => s.ratePaisa === i.ratePaisa);
    if (same) {
      same.qtyMilli += i.qtyMilli;
      same.chargedPaisa += amount - off;
    } else g.sold.push({ ratePaisa: i.ratePaisa, qtyMilli: i.qtyMilli, chargedPaisa: amount - off });
  }
  for (const l of back) at(lineKey(l)).back.push({ qtyMilli: l.qtyMilli, ratePaisa: l.ratePaisa });
  return {
    number: bill.number,
    chargedPaisa: before - bill.discountPaisa,
    givenPaisa: back.reduce((s, l) => s + lineAmount(l.qtyMilli, l.ratePaisa), 0),
    goods,
  };
}

/** What one unit was charged, in whole paisa, or null when the bill has it at several rates or only as a sample. */
export function billRate(g: Goods): number | null {
  const [s] = g.sold;
  return g.sold.length === 1 && s.ratePaisa > 0 && s.qtyMilli > 0 ? Math.floor((s.chargedPaisa * MILLI) / s.qtyMilli) : null;
}

/** A quantity and an amount as lines whose quantity x rate comes to exactly that amount. */
export function splitLine(qtyMilli: number, amountPaisa: number): Priced[] {
  // Under one unit, a paisa on the rate moves the amount by less than a paisa.
  if (qtyMilli < MILLI) return [{ qtyMilli, ratePaisa: Math.round((amountPaisa * MILLI) / qtyMilli) }];
  const ratePaisa = Math.floor((amountPaisa * MILLI) / qtyMilli);
  const units = Math.floor(qtyMilli / MILLI);
  const more = amountPaisa - lineAmount(qtyMilli, ratePaisa); // this many units at one paisa more
  if (more === 0) return [{ qtyMilli, ratePaisa }];
  if (more <= units) {
    const rest = qtyMilli - more * MILLI;
    return [...(rest > 0 ? [{ qtyMilli: rest, ratePaisa }] : []), { qtyMilli: more * MILLI, ratePaisa: ratePaisa + 1 }];
  }
  const part = qtyMilli - units * MILLI;
  const partAmount = Math.round((amountPaisa * part) / qtyMilli);
  return [...splitLine(part, partAmount), ...splitLine(units * MILLI, amountPaisa - partAmount)];
}

// Is this line at the rate the bill charged? Less than a paisa a unit away, and a
// paisa for rounding the line.
const atRate = (l: Priced, sold: Goods["sold"][number]) =>
  Math.abs(lineAmount(l.qtyMilli, l.ratePaisa) - (l.qtyMilli * sold.chargedPaisa) / sold.qtyMilli) <= l.qtyMilli / MILLI + 1;

/**
 * The lines of a return as they are saved, and what they give back.
 *
 *  - at the bill's rate: the exact share of what the bill charged, so bringing
 *    everything back, at once or bit by bit, gives back exactly the charge
 *  - beyond what was sold of it: the bill's free samples, which give nothing back
 *  - at any other rate: as typed
 *
 * No product gives back more than it was charged, nor the bill more than its
 * total. Past that by rounding, the line is trimmed; past that by more, refused.
 */
export function settleReturn<L extends Priced & { productId?: string | null; description?: string | null; name: string }>(
  bill: BillCredit,
  lines: L[]
): { lines: L[]; totalPaisa: number } | { error: string } {
  const states = new Map<string, ReturnType<typeof stateOf>>();
  const out: L[] = [];
  let totalPaisa = 0;
  for (const l of lines) {
    const key = lineKey(l);
    const s = states.get(key) ?? stateOf(bill.goods[key]);
    states.set(key, s);

    const typed = lineAmount(l.qtyMilli, l.ratePaisa);
    let amount = typed;
    let paidMilli = l.qtyMilli;
    const near = s.sold.filter((b) => atRate(l, b)).sort((a, b) => b.left - a.left)[0];
    const atBillRate = near && !(typed === 0 && s.samplesMilli > 0) && l.qtyMilli - near.left <= s.samplesMilli;
    if (atBillRate) {
      paidMilli = Math.min(l.qtyMilli, near.left);
      s.samplesMilli -= l.qtyMilli - paidMilli;
      near.left -= paidMilli;
      near.back += paidMilli;
      amount = Math.max(0, share(near.chargedPaisa, near.back, near.qtyMilli) - near.given);
      near.given += amount;
    } else s.other(l);

    const room = Math.max(0, s.charged - s.given);
    if (amount > room) {
      if (amount - room > s.slack) {
        return {
          error:
            `This return gives back ${formatPKR(amount)} for ${l.name}, but bill #${bill.number} charged ${formatPKR(s.charged)} for it` +
            `${s.given ? `, of which ${formatPKR(s.given)} was already given back` : ""}. The most it can give back is ${formatPKR(room)}. Lower the rate.`,
        };
      }
      if (atBillRate) near.given -= amount - room;
      amount = room;
    }
    s.given += amount;
    totalPaisa += amount;

    if (paidMilli === l.qtyMilli && amount === typed) out.push(l);
    else {
      if (paidMilli > 0) out.push(...splitLine(paidMilli, amount).map((p) => ({ ...l, ...p })));
      if (paidMilli < l.qtyMilli) out.push({ ...l, qtyMilli: l.qtyMilli - paidMilli, ratePaisa: 0 });
    }
  }
  const left = Math.max(0, bill.chargedPaisa - bill.givenPaisa);
  if (totalPaisa > left) {
    return {
      error:
        `This return gives back ${formatPKR(totalPaisa)}, but bill #${bill.number} charged ${formatPKR(bill.chargedPaisa)}` +
        `${bill.givenPaisa ? `, of which ${formatPKR(bill.givenPaisa)} was already given back` : ""}. The most it can give back is ${formatPKR(left)}. Lower the rate.`,
    };
  }
  return { lines: out, totalPaisa };
}

// How far earlier returns have used up one product of the bill.
function stateOf(goods: Goods = { sold: [], samplesMilli: 0, back: [] }) {
  const s = {
    // `back` and `given`: what came back at this rate; `left`: what has not come back at any.
    sold: goods.sold.filter((b) => b.qtyMilli > 0).map((b) => ({ ...b, left: b.qtyMilli, back: 0, given: 0 })),
    samplesMilli: goods.samplesMilli,
    charged: goods.sold.reduce((t, b) => t + b.chargedPaisa, 0),
    given: 0,
    // What rounding alone can add up to.
    slack: goods.sold.reduce((t, b) => t + b.qtyMilli, 0) / MILLI + goods.back.length + 1,
    /** Goods that came back at a rate of their own, or for nothing. */
    other(l: Priced) {
      let qty = l.qtyMilli;
      if (l.ratePaisa === 0) {
        const free = Math.min(qty, s.samplesMilli);
        s.samplesMilli -= free;
        qty -= free;
      }
      // Counted against the nearest rate first.
      for (const b of [...s.sold].sort((x, y) => Math.abs(x.ratePaisa - l.ratePaisa) - Math.abs(y.ratePaisa - l.ratePaisa))) {
        const take = Math.min(qty, b.left);
        b.left -= take;
        qty -= take;
      }
    },
  };
  for (const l of goods.back) {
    const amount = lineAmount(l.qtyMilli, l.ratePaisa);
    s.given += amount;
    const near = l.ratePaisa === 0 && s.samplesMilli > 0 ? undefined : s.sold.filter((b) => atRate(l, b)).sort((x, y) => y.left - x.left)[0];
    if (near && near.left >= l.qtyMilli) {
      near.left -= l.qtyMilli;
      near.back += l.qtyMilli;
      near.given += amount;
    } else s.other(l);
  }
  return s;
}
