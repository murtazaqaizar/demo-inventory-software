// Tallying one website order with the bills made for it. Pure: no database, so
// scripts/verify-online-orders.mts can test every rule.
//
// The answer is always worked out fresh from the order copy and the bills as they
// are now. Nothing is stored, so editing or voiding a bill, or cancelling the order
// on the website, shows up the next time anyone looks.

import { formatPKR } from "@/lib/money";
import { MILLI, formatQty, lineAmount } from "@/lib/qty";
import { normalizePkPhone } from "@/lib/whatsapp";

export type OrderItem = { code: string; brand: string; model: string; name: string; qty: number; unitPricePaisa: number };
export type Slip = { number: number; madeAt: string; cancelled: boolean; items: { code: string; qty: number }[] };

export type TallyOrder = {
  ref: string;
  status: string;
  payment: string;
  customerPhone: string;
  shippingPaisa: number;
  totalPaisa: number;
  discountPaisa: number;
  refundedPaisa: number; // given back, as the website has it
  placedAt: Date;
  items: OrderItem[];
  slips: Slip[];
  closedReason: string | null;
  acceptedMark: string | null;
};

export type TallyBill = {
  number: number;
  status: "ACTIVE" | "VOIDED" | "RECORD";
  customerPhone: string | null;
  isCashCustomer: boolean;
  discountPaisa: number;
  items: { productId: string | null; description: string | null; qtyMilli: number; ratePaisa: number; isSample: boolean }[];
  paidBy: string[]; // CASH, CHEQUE, ONLINE
  returnedPaisa: number; // credit notes made against this bill
};

/** Website code → our product, what it has in stock (thousandths), and how our bills write its name (once per color). */
export type Matched = { productId: string; stockMilli: number; labels?: string[] };

export type Conflict = { kind: string; text: string };

export type Tally = {
  /** OPEN = not entered, MATCH, DIFF = entered with a difference, CLOSED = not needed. */
  state: "OPEN" | "MATCH" | "DIFF" | "CLOSED";
  conflicts: Conflict[]; // things that need fixing or accepting
  notes: Conflict[]; // worth knowing, but no difference in goods or money
  accepted: boolean; // the owner accepted exactly these conflicts
  mark: string; // identifies these conflicts, for accepting them
  billedPaisa: number;
  late: boolean; // confirmed more than a day ago and still not entered
};

export const PAYMENT: Record<string, string> = { COD: "Cash on delivery", BANK: "Bank transfer", PAY_AT_PICKUP: "Pay at pickup", JAZZCASH: "JazzCash", EASYPAISA: "Easypaisa", CARD: "Card, by payment link" };
/** Paid from an account, not in cash. */
export const PAID_BEFORE = ["BANK", "JAZZCASH", "EASYPAISA", "CARD"];

const DAY_MS = 86_400_000;
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
export const itemLabel = (i: { brand: string; model: string }) => `${i.brand} ${i.model}`.trim();
export const dcLabel = (n: number) => `DC-${String(n).padStart(4, "0")}`;
export const pkPhone = (raw: string | null | undefined) => normalizePkPhone(raw).slice(-10);
export const isDeliveryLine = (l: { productId: string | null; description: string | null }) =>
  !l.productId && /\b(deliver|shipping|courier|freight|cartage)/i.test(l.description ?? "");

// Free text on a bill that names a website item, surest first.

/** By its code: "Drill (PRD-12)". */
function namesCode(description: string, i: OrderItem): boolean {
  const text = description.toLowerCase();
  const code = i.code.toLowerCase();
  return !!code && (text.includes(`(${code})`) || text.split(/[^a-z0-9-]+/).includes(code));
}

/** The line the bill form adds for what is short: our own product's name, then "(from outside)". */
const fromOutside = (description: string, labels: string[]) => {
  const m = /^(.*?)\s*\(from outside\)$/i.exec(description.trim());
  // Letters of any script: `norm` keeps only a-z and 0-9, so every Urdu name would be the same.
  // A name with no letters at all is compared as it is.
  const key = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "") || s.trim();
  return !!m && labels.some((l) => key(l) === key(m[1]));
};

/** By its brand and model: how much of the name matched, 0 = none of it. */
function namesModel(description: string, i: OrderItem): number {
  const label = norm(itemLabel(i));
  return label.length >= 4 && norm(description).includes(label) ? label.length : 0;
}

export const billTotalOf = (b: Pick<TallyBill, "items" | "discountPaisa">) =>
  b.items.reduce((s, l) => s + (l.isSample ? 0 : lineAmount(l.qtyMilli, l.ratePaisa)), 0) - b.discountPaisa;

type Group = { label: string; codes: string[]; productId: string | null; ourLabels: string[]; orderedMilli: number; prices: Set<number>; items: OrderItem[] };

/** Order items by product: two website items can be one product of ours in two colors. */
function groupItems(items: OrderItem[], matches: Map<string, Matched>): Group[] {
  const groups = new Map<string, Group>();
  for (const i of items) {
    const match = matches.get(i.code);
    const productId = match?.productId ?? null;
    const key = productId ?? `code:${i.code}`;
    const g = groups.get(key) ?? { label: itemLabel(i), codes: [], productId, ourLabels: match?.labels ?? [], orderedMilli: 0, prices: new Set<number>(), items: [] };
    g.codes.push(i.code);
    g.orderedMilli += i.qty * MILLI;
    g.prices.add(i.unitPricePaisa);
    g.items.push(i);
    groups.set(key, g);
  }
  return [...groups.values()];
}

/** How much of each website item the bills already cover, in thousandths by code. */
export function billedByGroup(items: OrderItem[], bills: TallyBill[], matches: Map<string, Matched>) {
  const lines = bills.filter((b) => b.status !== "VOIDED").flatMap((b) => b.items);
  const all = groupItems(items, matches);
  // Each line goes to one item. A code beats a name, and a longer name beats a shorter one:
  // "GBH 2-26 DRE" also contains "GBH 2-26". Only a line that names no item by its code can be
  // the delivery charge, because "Delivery hose (PRD-12)" is goods.
  const itemOf = (l: (typeof lines)[number]): Group | undefined => {
    if (l.productId) return all.find((g) => g.productId === l.productId);
    const text = l.description ?? "";
    const sure = all.find((g) => g.items.some((i) => namesCode(text, i))) ?? all.find((g) => fromOutside(text, g.ourLabels));
    if (sure || isDeliveryLine(l)) return sure;
    let best: Group | undefined;
    let most = 0;
    for (const g of all) {
      const matched = Math.max(...g.items.map((i) => namesModel(text, i)));
      if (matched > most) [best, most] = [g, matched];
    }
    return best;
  };
  const owner = new Map(lines.map((l) => [l, itemOf(l)]));
  const groups = all.map((g) => {
    const mine = lines.filter((l) => owner.get(l) === g);
    return { ...g, lines: mine, billedMilli: mine.reduce((s, l) => s + l.qtyMilli, 0) };
  });
  const rest = lines.filter((l) => !owner.get(l));
  return { groups, extra: rest.filter((l) => !isDeliveryLine(l)), deliveryLines: rest.filter(isDeliveryLine) };
}

const billNames = (bills: TallyBill[]) => `bill${bills.length > 1 ? "s" : ""} ${bills.map((b) => `#${b.number}`).join(", ")}`;

export function tallyOrder(order: TallyOrder, bills: TallyBill[], matches: Map<string, Matched>, now = new Date()): Tally {
  const conflicts: Conflict[] = [];
  const notes: Conflict[] = [];
  const add = (kind: string, text: string) => conflicts.push({ kind, text });

  const live = bills.filter((b) => b.status !== "VOIDED");
  const voided = bills.filter((b) => b.status === "VOIDED");
  const cancelled = order.status === "CANCELLED";
  const slips = order.slips.filter((s) => !s.cancelled);
  const billedPaisa = live.reduce((s, b) => s + billTotalOf(b), 0);
  const waiting = live.length === 0 && !cancelled && !order.closedReason;

  if (cancelled) {
    // All returned but for under a rupee is rounding: a discounted bill's return
    // rates are whole paisa.
    const active = live.filter((b) => {
      const left = billTotalOf(b) - b.returnedPaisa;
      return left > 0 && (left >= 100 || b.returnedPaisa === 0);
    });
    if (active.length) add("Cancelled", `Cancelled on the website, but ${billNames(active)} still counts here. Void it, or make a return.`);
    if (slips.length) add("DC slip", `Cancelled on the website, but ${slips.map((s) => dcLabel(s.number)).join(", ")} was made. Check whether the goods went out.`);
  } else if (waiting) {
    if (voided.length) add("Voided", `The ${billNames(voided)} for this order was voided, but the order is still open on the website.`);
    if (slips.length) add("Sent, no bill", `${slips.map((s) => dcLabel(s.number)).join(", ")} went out, but there is no bill.`);
    for (const g of groupItems(order.items, matches)) {
      const stock = matches.get(g.codes[0])?.stockMilli;
      if (stock !== undefined && stock < g.orderedMilli) {
        add("Stock", `${g.label}: the order needs ${formatQty(g.orderedMilli)}, the software has ${formatQty(stock)}.`);
      }
    }
  } else if (live.length) {
    const totals = live.map(billTotalOf);
    const twice = live.filter((_, i) => totals.some((t, j) => j !== i && t === totals[i]));
    if (twice.length > 1) add("Entered twice", `${billNames(twice)} have the same total. This order may be entered twice.`.replace(/^b/, "B"));

    const diff = billedPaisa - order.totalPaisa;
    // Under a rupee is rounding: website prices are whole rupees, a percent discount is not.
    if (Math.abs(diff) >= 100) {
      add("Total", `Billed ${formatPKR(billedPaisa)}, the order is ${formatPKR(order.totalPaisa)}: ${formatPKR(Math.abs(diff))} ${diff > 0 ? "more" : "less"} on the bill.`);
    }

    const { groups, extra, deliveryLines } = billedByGroup(order.items, live, matches);
    const unsure = groups.filter((g) => !g.productId && g.lines.length === 0);
    for (const g of groups) {
      if (unsure.includes(g) && extra.length) continue; // may be one of the extra lines: said once, below
      if (g.billedMilli !== g.orderedMilli) {
        add("Items", g.billedMilli === 0 ? `${g.label}: ordered ${formatQty(g.orderedMilli)}, not on the bill.` : `${g.label}: ordered ${formatQty(g.orderedMilli)}, billed ${formatQty(g.billedMilli)}.`);
      }
      const odd = g.lines.find((l) => !l.isSample && !g.prices.has(l.ratePaisa));
      if (odd) add("Price", `${g.label}: ${[...g.prices].map(formatPKR).join(" or ")} on the website, ${formatPKR(odd.ratePaisa)} on the bill.`);
      const sent = slips.reduce((s, x) => s + x.items.reduce((t, i) => t + (g.codes.includes(i.code) ? i.qty * MILLI : 0), 0), 0);
      if (sent > g.billedMilli && g.lines.length) add("DC slip", `${g.label}: DC slips sent ${formatQty(sent)}, billed ${formatQty(g.billedMilli)}.`);
    }
    if (extra.length && unsure.length) {
      notes.push({ kind: "Can't check", text: `${unsure.map((g) => g.label).join(", ")} is not matched to a software product, so its quantity and price can't be checked.` });
    } else if (extra.length) {
      add("Items", `${extra.length} line${extra.length > 1 ? "s" : ""} on the bill ${extra.length > 1 ? "are" : "is"} not on the website order.`);
    }

    const delivery = deliveryLines.reduce((s, l) => s + (l.isSample ? 0 : lineAmount(l.qtyMilli, l.ratePaisa)), 0);
    if (delivery !== order.shippingPaisa) {
      add("Delivery", `Delivery is ${formatPKR(order.shippingPaisa)} on the website, ${delivery ? formatPKR(delivery) : "nothing"} on the bill.`);
    }
    const discount = live.reduce((s, b) => s + b.discountPaisa, 0);
    if (Math.abs(discount - order.discountPaisa) >= 100) {
      add("Discount", order.discountPaisa ? `Discount is ${formatPKR(order.discountPaisa)} on the website, ${discount ? formatPKR(discount) : "nothing"} on the bill.` : `The bill gives ${formatPKR(discount)} discount. The website order has none.`);
    }
    const returned = live.reduce((s, b) => s + b.returnedPaisa, 0);
    const refunded = order.refundedPaisa;
    if (Math.abs(returned - refunded) >= 100) {
      add(
        "Return",
        !refunded
          ? `${formatPKR(returned)} was returned against the bill. The website order shows no money given back.`
          : !returned
            ? `${formatPKR(refunded)} was given back on the website, but there is no return against the bill.`
            : `${formatPKR(returned)} was returned against the bill, ${formatPKR(refunded)} was given back on the website.`
      );
    }

    const phone = pkPhone(order.customerPhone);
    // A blank phone means the website hides customer details, so there is nothing to compare.
    const other = live.filter((b) => phone && !b.isCashCustomer && b.customerPhone && pkPhone(b.customerPhone) !== phone);
    if (other.length) notes.push({ kind: "Customer", text: `The phone number on ${billNames(other)} is not the one on the website order.` });
    const methods = new Set(live.flatMap((b) => b.paidBy));
    const before = PAID_BEFORE.includes(order.payment);
    if (before && methods.has("CASH")) notes.push({ kind: "Payment", text: `The website says ${PAYMENT[order.payment]}, the bill took cash.` });
    if (!before && (methods.has("ONLINE") || methods.has("CHEQUE"))) {
      notes.push({ kind: "Payment", text: "The website says cash, the bill was paid online or by cheque." });
    }
  }

  const mark = conflicts.map((c) => `${c.kind}: ${c.text}`).sort().join("\n");
  const accepted = conflicts.length > 0 && !waiting && order.acceptedMark === mark;
  const state = live.length && !(cancelled && !conflicts.length) ? (conflicts.length && !accepted ? "DIFF" : "MATCH") : waiting ? "OPEN" : "CLOSED";
  return {
    state,
    conflicts,
    notes,
    accepted,
    mark,
    billedPaisa,
    late: waiting && order.status !== "PENDING" && now.getTime() - order.placedAt.getTime() > DAY_MS,
  };
}

// ---------------------------------------------------------------------------
// The website order number on a bill
// ---------------------------------------------------------------------------

/** "abs 2026 1234", "2026-1234" → "ABS-2026-1234". Null when it can't be one; "" when blank. */
export function cleanRef(text: string): string | null {
  const s = text.trim().toUpperCase().replace(/[\s_/]+/g, "-");
  if (!s) return "";
  const m = /^(?:ABS-?)?(\d{4})-?(\d{4,6})$/.exec(s);
  return m ? `ABS-${m[1]}-${m[2]}` : null;
}

// ---------------------------------------------------------------------------
// Which bill might already be this order
// ---------------------------------------------------------------------------

export type Suggestion<B> = { bill: B; score: number; why: string[] };

/** Unlinked bills that look like this order, best first. Staff decide. */
export function suggestBills<B extends TallyBill & { date: Date }>(order: TallyOrder, bills: B[], matches: Map<string, Matched>): Suggestion<B>[] {
  const phone = pkPhone(order.customerPhone);
  return bills
    .map((bill) => {
      const why: string[] = [];
      let score = 0;
      const add = (points: number, reason: string) => {
        score += points;
        why.push(reason);
      };
      if (phone && bill.customerPhone && pkPhone(bill.customerPhone) === phone) add(3, "same phone");
      const total = billTotalOf(bill);
      if (Math.abs(total - order.totalPaisa) < 100) add(3, "same total");
      else if (Math.abs(total - (order.totalPaisa - order.shippingPaisa)) < 100) add(2, "same total without delivery");
      const { groups } = billedByGroup(order.items, [bill], matches);
      const hit = groups.filter((g) => g.lines.length).length;
      if (hit) add(hit === groups.length ? 3 : 1, hit === groups.length ? "same items" : `${hit} of ${groups.length} items`);
      if (Math.abs(bill.date.getTime() - order.placedAt.getTime()) <= 3 * DAY_MS) add(1, "close date");
      return { bill, score, why };
    })
    .filter((s) => s.score >= 3)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}

// ---------------------------------------------------------------------------
// Which of our products a website product is
// ---------------------------------------------------------------------------

type WebProduct = { code: string; brand: string; model: string };
type OurProduct = { id: string; code: string; name: string; model: string | null; brand: { name: string } | null };
export type ProductSuggestion = { productId: string; sure: boolean; why: string };

/**
 * Our best guess for each website product. The two systems number products on their
 * own ("PRD-0381" can be a drill here and a hammer there), so a shared code counts as
 * sure only when the model agrees too. Everything else is a guess for staff to check.
 */
export function suggestProducts(web: WebProduct[], ours: OurProduct[]): Map<string, ProductSuggestion> {
  const push = (m: Map<string, OurProduct[]>, k: string, p: OurProduct) => void (k && m.set(k, [...(m.get(k) ?? []), p]));
  const byCode = new Map(ours.map((p) => [p.code.toLowerCase(), p]));
  const byBrandModel = new Map<string, OurProduct[]>();
  const byModel = new Map<string, OurProduct[]>();
  for (const p of ours) {
    if (!p.model) continue;
    push(byModel, norm(p.model), p);
    if (p.brand) push(byBrandModel, `${norm(p.brand.name)}|${norm(p.model)}`, p);
  }
  const out = new Map<string, ProductSuggestion>();
  for (const w of web) {
    const model = norm(w.model);
    const code = byCode.get(w.code.toLowerCase());
    const codeAgrees = !!code && model.length > 1 && norm(`${code.name}${code.model ?? ""}`).includes(model);
    const same = byBrandModel.get(`${norm(w.brand)}|${model}`) ?? [];
    const alike = byModel.get(model) ?? [];
    if (code && codeAgrees) out.set(w.code, { productId: code.id, sure: true, why: "Same code and model" });
    else if (model && same.length === 1) out.set(w.code, { productId: same[0].id, sure: true, why: "Same brand and model" });
    else if (model && same.length > 1) out.set(w.code, { productId: same[0].id, sure: false, why: `${same.length} products have this brand and model` });
    else if (model.length > 2 && alike.length === 1) out.set(w.code, { productId: alike[0].id, sure: false, why: "Same model, other or no brand" });
    else if (code) out.set(w.code, { productId: code.id, sure: false, why: "Same code, but a different model" });
  }
  return out;
}
