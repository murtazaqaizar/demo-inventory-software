"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createInvoice, editInvoice, getLastPrice, type ShortStock } from "../actions";
import { saveQuotation } from "../../quotations/actions";
import {
  Button,
  Input,
  Label,
  Panel,
  Select,
  StickyActionBar,
  TotalReadout,
  numInputClass,
} from "@/components/ui";
import { ProductPicker, type PickerProduct } from "@/components/product-picker";
import type { AccountOption } from "@/lib/money-accounts";
import { LineColorSelect } from "@/components/line-color";
import { formatPKR } from "@/lib/money";
import { productLabel } from "@/lib/product-label";
import { SHOP_LOCATION_ID, locStockKey, type LocationRef } from "@/lib/locations";
import { PIECE, PIECE_UNIT_ID, formatQtyUnit, fromMilli, lineAmount, qtyStep, toMilli, type Unit, type UnitOption } from "@/lib/qty";

// Warnings the person has seen and said yes to.
type Ack = { belowCost?: boolean; shortStock?: boolean; overLimit?: boolean; website?: boolean; oldMoney?: boolean; quoteCustomer?: boolean; sameOldBill?: boolean };
type CustomerOpt = { id: string; name: string; isCash: boolean };
// A "stock" line sells a product, in that product's unit. A "custom" line is free
// text for goods bought from outside for this customer: it has its own unit and an
// optional cost, and never touches stock.
type Line = {
  kind: "stock" | "custom";
  productId: string;
  colorId: string; // stock lines of products with colors; "" otherwise
  description: string;
  unitId: string; // custom lines only — a stock line uses its product's unit
  qty: string;
  rateRs: string;
  costRs: string; // custom lines only
  paidNow: boolean; // custom lines only: take the cost out of Cash or Bank with this bill
  paidFromId: string; // the account it comes out of; "" = the first one
  isSample: boolean;
  lastHint?: string | null;
};
type Pay = { method: "CASH" | "CHEQUE" | "ONLINE"; amountRs: string; accountId: string; chequeNumber: string; chequeBank: string; chequeDate: string };

const emptyLine: Line = { kind: "stock", productId: "", colorId: "", description: "", unitId: PIECE_UNIT_ID, qty: "", rateRs: "", costRs: "", paidNow: false, paidFromId: "", isSample: false };
const emptyCustom: Line = { ...emptyLine, kind: "custom" };
const emptyPay: Pay = { method: "CASH", amountRs: "", accountId: "", chequeNumber: "", chequeBank: "", chequeDate: "" };

// What the form starts from: a saved bill or quotation being edited, or a
// quotation being turned into a bill.
export type BillSeed = {
  customerId: string;
  date: string; // YYYY-MM-DD
  locationId?: string; // where an edited bill sold from (client C); blank = Shop
  lines: {
    productId: string | null;
    colorId: string | null;
    description: string | null;
    unit: string; // short label snapshot from the saved line
    qty: number; // in the unit (not thousandths)
    rateRs: number;
    costRs: number;
    costPaidFromId?: string | null; // account that paid for an outside item
    isSample: boolean;
  }[];
  payments: {
    method: "CASH" | "CHEQUE" | "ONLINE";
    amountRs: number;
    accountId?: string | null;
    chequeNumber?: string;
    chequeBank?: string;
    chequeDate?: string;
  }[];
  // Old paper bill (client request 2026-12-05): no stock moves.
  isOld?: boolean;
  oldBillNo?: string;
  recordOnly?: boolean; // counts in no balance or report
  discountRs?: number; // whole-bill discount in rupees, e.g. 100
  websiteRef?: string; // the website order it is for
};

export type BillEdit = BillSeed & { invoiceId: string; number: number };

export function BillingBuilder({
  products,
  customers,
  units,
  today,
  edit,
  mode = "bill",
  seed,
  quote,
  fromQuote,
  locations = [],
  locStock = {},
  canOldBill = false,
  startOld = false,
  reissue,
  isOwner = false,
  accounts = [],
  canWebsite = false,
  fromWebsite,
}: {
  /** Cash / Bank / wallet accounts in use, for "Into" on each payment (client request 2026-12-18). */
  accounts?: AccountOption[];
  products: PickerProduct[];
  /** Stock locations (client C). With fewer than two, no "Sell from" choice is shown. */
  locations?: LocationRef[];
  /** locStockKey(product, color, location) → thousandths, so stock shown follows "Sell from". */
  locStock?: Record<string, number>;
  customers: CustomerOpt[];
  units: UnitOption[]; // for custom lines
  // Today comes from the server rather than the browser: it is the server's
  // clock that decides whether a saved date counts as "today", and reading the
  // browser's during render would differ from the server-rendered HTML.
  today: string;
  edit?: BillEdit;
  // "quote" saves a quotation: no payment, no stock or credit checks.
  mode?: "bill" | "quote";
  seed?: BillSeed;
  quote?: { quotationId: string; number: number }; // editing this quotation
  fromQuote?: { quotationId: string; number: number }; // this bill accepts it
  /** May tick "Old bill" (owner, or staff with the Old bills switch). */
  canOldBill?: boolean;
  /** Open with "Old bill" already ticked (the Billing page's "+ Old bill"). */
  startOld?: boolean;
  // This new bill replaces (voids) that one. `cheques`: the ones it was paid with.
  reissue?: { invoiceId: string; number: number; cheques?: { number: string; cleared: boolean }[] };
  // Only the owner may sell past stock (with a reason); staff see the split option only.
  isOwner?: boolean;
  /** May link bills to website orders: shows the "Website order no." field. */
  canWebsite?: boolean;
  fromWebsite?: { ref: string }; // this bill was started from a website order
}) {
  const isQuote = mode === "quote";
  const init = edit ?? seed;
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [belowCost, setBelowCost] = useState<string[] | null>(null);
  const [oldMoney, setOldMoney] = useState<string | null>(null);
  const [quoteWarning, setQuoteWarning] = useState<string | null>(null);
  const [sameOldBill, setSameOldBill] = useState<string | null>(null);
  const [shortStock, setShortStock] = useState<ShortStock[] | null>(null);
  const [creditWarning, setCreditWarning] = useState<string | null>(null);
  const [websiteWarning, setWebsiteWarning] = useState<string | null>(null);
  const [websiteRef, setWebsiteRef] = useState(init?.websiteRef ?? "");
  const offerWebsite = !isQuote && canWebsite;

  const [customerId, setCustomerId] = useState(
    init?.customerId ?? customers.find((c) => c.isCash)?.id ?? ""
  );
  // Goods often go out before the bill is written up, so the date is editable
  // rather than fixed to the moment you press save.
  const [date, setDate] = useState(init?.date ?? today);
  // Where the stock comes out of. Quotations move no stock, so they don't choose.
  const [locationId, setLocationId] = useState(init?.locationId ?? SHOP_LOCATION_ID);
  // Old paper bill: typed in after the fact, takes nothing from stock. Its money
  // either counts like a normal bill, or (record only) nowhere at all.
  const [isOld, setIsOld] = useState(!!init?.isOld || (startOld && canOldBill));
  const [oldBillNo, setOldBillNo] = useState(init?.oldBillNo ?? "");
  const [recordOnly, setRecordOnly] = useState(!!init?.recordOnly);
  const offerOld = !isQuote && !fromQuote && (canOldBill || !!init?.isOld);
  const chooseLocation = !isQuote && !isOld && locations.length > 1;
  const locationName = locations.find((l) => l.id === locationId)?.name ?? "Shop";
  // The products, with stock figures for the chosen location (totals when there's
  // only one location — the same numbers, as all stock is there).
  const productsAt: PickerProduct[] = useMemo(
    () =>
      !chooseLocation
        ? products
        : products.map((p) => {
            const colors = p.colors ?? [];
            const colorStock = Object.fromEntries(colors.map((c) => [c.id, locStock[locStockKey(p.id, c.id, locationId)] ?? 0]));
            const stock = colors.length
              ? Object.values(colorStock).reduce((s, q) => s + q, 0)
              : (locStock[locStockKey(p.id, null, locationId)] ?? 0);
            return { ...p, stock, colorStock };
          }),
    [products, locStock, locationId, chooseLocation]
  );
  const [lines, setLines] = useState<Line[]>(
    init
      ? init.lines.map((l) => ({
          kind: l.productId ? ("stock" as const) : ("custom" as const),
          productId: l.productId ?? "",
          colorId: l.colorId ?? "",
          description: l.description ?? "",
          unitId: units.find((u) => u.short === l.unit)?.id ?? PIECE_UNIT_ID,
          qty: String(l.qty),
          rateRs: l.isSample ? "" : String(l.rateRs),
          costRs: !l.productId && l.costRs ? String(l.costRs) : "",
          paidNow: !l.productId && !!l.costPaidFromId,
          paidFromId: l.costPaidFromId ?? "",
          isSample: l.isSample,
        }))
      : [{ ...emptyLine }]
  );
  const [payments, setPayments] = useState<Pay[]>(
    init && init.payments.length > 0
      ? init.payments.map((p) => ({
          ...emptyPay,
          method: p.method,
          amountRs: String(p.amountRs),
          accountId: p.accountId ?? "",
          chequeNumber: p.chequeNumber ?? "",
          chequeBank: p.chequeBank ?? "",
          chequeDate: p.chequeDate ?? "",
        }))
      : [{ ...emptyPay }]
  );

  const selectedCustomer = customers.find((c) => c.id === customerId);

  // One line's amount as typed (qty × rate), shown beside the rate.
  const amountOf = (l: Line) =>
    l.isSample ? 0 : lineAmount(toMilli(l.qty || 0) || 0, Math.round((Number(l.rateRs) || 0) * 100));
  // An outside item's whole cost (qty × cost), for "I paid for this item now".
  const costOf = (l: Line) => lineAmount(toMilli(l.qty || 0) || 0, Math.round((Number(l.costRs) || 0) * 100));
  // Quotations and record-only bills move no money, so they don't offer it.
  const offerPaidNow = !isQuote && !(isOld && recordOnly) && accounts.length > 0;
  const linesPaisa = useMemo(() => lines.reduce((s, l) => s + amountOf(l), 0), [lines]);
  // Whole-bill discount in rupees (client request 2026-12-18: Rs 5,100 less a
  // Rs 100 discount = Rs 5,000). The server checks it again against the lines.
  const [discountRs, setDiscountRs] = useState(init?.discountRs ? String(init.discountRs) : "");
  const discountPaisa = Math.max(0, Math.round((Number(discountRs) || 0) * 100));
  const discountTooBig = discountPaisa > linesPaisa;
  const totalPaisa = linesPaisa - Math.min(discountPaisa, linesPaisa);
  const paidPaisa = useMemo(
    () => payments.reduce((s, p) => s + Math.round((Number(p.amountRs) || 0) * 100), 0),
    [payments]
  );
  const udhaarPaisa = Math.max(0, totalPaisa - paidPaisa);

  function updateLine(i: number, patch: Partial<Line>) {
    setLines((prev) => prev.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  }
  function updatePay(i: number, patch: Partial<Pay>) {
    setPayments((prev) => prev.map((p, idx) => (idx === i ? { ...p, ...patch } : p)));
  }

  async function onProductChange(i: number, productId: string) {
    // A one-color product needs no choice; otherwise the counter picks.
    const colors = products.find((p) => p.id === productId)?.colors ?? [];
    updateLine(i, { productId, colorId: colors.length === 1 ? colors[0].id : "", lastHint: null });
    if (!productId || !customerId || selectedCustomer?.isCash) return;
    const last = await getLastPrice(customerId, productId);
    if (last) {
      const unit = products.find((p) => p.id === productId)?.unit ?? PIECE;
      updateLine(i, {
        lastHint: `Last: Rs ${last.rateRs.toFixed(2)} / ${unit.short}`,
        rateRs: lines[i].rateRs || String(last.rateRs),
      });
    }
  }

  const [notice, setNotice] = useState<string | null>(null);

  // Client B: "I have 45, the order is 100 — let me add the other 55 from outside."
  // Each short line keeps what's on the shelf; the rest becomes a custom line
  // (bought from outside) at the same rate, so stock never goes negative.
  function splitFromOutside(short: ShortStock[]) {
    setLines((prev) => {
      let next = [...prev];
      const added: Line[] = [];
      for (const s of short) {
        let need = s.requested - Math.max(0, s.available); // thousandths still missing
        const outside = need;
        const matches = next
          .map((l, idx) => ({ l, idx }))
          .filter(({ l }) => l.kind === "stock" && l.productId === s.productId && (l.colorId || null) === s.colorId);
        const rate = matches[0]?.l.rateRs ?? "";
        for (const { l, idx } of [...matches].reverse()) {
          if (need <= 0) break;
          const have = toMilli(l.qty || 0) || 0;
          const take = Math.min(have, need);
          need -= take;
          next[idx] = { ...l, qty: String(fromMilli(have - take)) };
        }
        const product = products.find((p) => p.id === s.productId);
        const colorName = product?.colors?.find((c) => c.id === s.colorId)?.name;
        added.push({
          ...emptyCustom,
          description: (product ? productLabel(product, colorName) : "") + " (from outside)",
          unitId: units.find((u) => u.short === product?.unit?.short)?.id ?? PIECE_UNIT_ID,
          qty: String(fromMilli(outside)),
          rateRs: rate,
        });
      }
      // Drop stock lines emptied by the split (keep at least one line on the bill).
      next = next.filter((l) => !(l.kind === "stock" && l.productId && (toMilli(l.qty || 0) || 0) === 0));
      return [...next, ...added];
    });
    clearWarnings();
    setNotice("Split done: what's in stock stays on the bill, the rest was added as \"from outside\" lines at the same rate. Add their cost if you know it, then save.");
  }

  function clearWarnings() {
    setError(null);
    setNotice(null);
    setBelowCost(null);
    setShortStock(null);
    setCreditWarning(null);
    setWebsiteWarning(null);
    setOldMoney(null);
    setQuoteWarning(null);
    setSameOldBill(null);
  }

  function submit(ack: Ack = {}) {
    clearWarnings();
    setAcked({ for: content, yes: ack });
    const items = lines
      .filter((l) => (l.kind === "stock" ? l.productId : l.description.trim()) && Number(l.qty) > 0)
      .map((l) =>
        l.kind === "stock"
          ? {
              productId: l.productId,
              colorId: l.colorId || undefined,
              qty: Number(l.qty),
              rateRs: l.isSample ? 0 : Number(l.rateRs) || 0,
              isSample: l.isSample,
            }
          : {
              description: l.description.trim(),
              unitId: l.unitId,
              qty: Number(l.qty),
              rateRs: Number(l.rateRs) || 0,
              costRs: Number(l.costRs) || undefined,
              costPaidFromId: offerPaidNow && l.paidNow ? l.paidFromId || accounts[0].id : undefined,
              isSample: false,
            }
      );
    if (items.length === 0) {
      setError("Add at least one line with a product (or custom item name) and quantity.");
      return;
    }
    if (Number(discountRs) < 0 || discountTooBig) {
      setError("The discount can't be more than the bill.");
      return;
    }
    const noCost = offerPaidNow && lines.find((l) => l.kind === "custom" && l.paidNow && l.description.trim() && !(Number(l.costRs) > 0));
    if (noCost) {
      setError(`Enter your cost for ${noCost.description.trim()}, or untick "I paid for this item now".`);
      return;
    }
    const noColor = lines.find(
      (l) => l.kind === "stock" && l.productId && !l.colorId && (products.find((p) => p.id === l.productId)?.colors?.length ?? 0) > 0
    );
    if (noColor) {
      setError(`Pick a color for ${products.find((p) => p.id === noColor.productId)?.name}.`);
      return;
    }
    if (!customerId) {
      setError("Select a customer (or Cash Sale).");
      return;
    }
    const pays = (isOld && recordOnly ? [] : payments)
      .filter((p) => Number(p.amountRs) > 0)
      .map((p) => ({
        method: p.method,
        amountRs: Number(p.amountRs),
        accountId: p.method === "CHEQUE" ? undefined : p.accountId || undefined,
        chequeNumber: p.chequeNumber || undefined,
        chequeBank: p.chequeBank || undefined,
        chequeDate: p.chequeDate || undefined,
      }));

    if (isQuote) {
      startTransition(async () => {
        const payload = { customerId, date, items, payments: pays, discountRs: discountPaisa / 100, confirmBelowCost: !!ack.belowCost };
        const res = await saveQuotation(quote ? { ...payload, quotationId: quote.quotationId } : payload);
        if (res.ok) router.push(`/quotations/${res.quotationId}/print`);
        else if (res.belowCost) setBelowCost(res.belowCost);
        else setError(res.error ?? "Could not save the quotation.");
      });
      return;
    }

    startTransition(async () => {
      const payload = {
        customerId,
        date,
        locationId,
        payments: pays,
        items,
        discountRs: discountPaisa / 100,
        confirmBelowCost: !!ack.belowCost,
        confirmShortStock: !!ack.shortStock,
        confirmOverLimit: !!ack.overLimit,
        confirmWebsite: !!ack.website,
        confirmOldMoney: !!ack.oldMoney,
        confirmQuoteCustomer: !!ack.quoteCustomer,
        confirmSameOldBill: !!ack.sameOldBill,
        websiteRef: offerWebsite ? websiteRef : undefined,
        isOld,
        oldBillNo: isOld ? oldBillNo.trim() || undefined : undefined,
        recordOnly: isOld && recordOnly,
        shortStockReason: ack.shortStock ? shortReason.trim() : undefined,
      };
      const res = edit
        ? await editInvoice({ ...payload, invoiceId: edit.invoiceId })
        : await createInvoice({
            ...payload,
            ...(fromQuote ? { quotationId: fromQuote.quotationId } : {}),
            ...(reissue ? { replacesInvoiceId: reissue.invoiceId } : {}),
          });
      if (res.ok) {
        router.push(`/billing/${res.invoiceId}/print`);
      } else if (res.shortStock) {
        setShortStock(res.shortStock);
      } else if (res.belowCost) {
        setBelowCost(res.belowCost);
      } else if (res.creditWarning) {
        setCreditWarning(res.creditWarning);
      } else if (res.websiteWarning) {
        setWebsiteWarning(res.websiteWarning);
      } else if (res.oldMoney) {
        setOldMoney(res.oldMoney);
      } else if (res.quoteWarning) {
        setQuoteWarning(res.quoteWarning);
      } else if (res.sameOldBill) {
        setSameOldBill(res.sameOldBill);
      } else {
        setError(res.error ?? "Could not save the bill.");
      }
    });
  }

  // Once a warning is acknowledged we keep acknowledging it on the retry, as long
  // as the form still says what it was asked about. Change anything (another
  // customer, a lower rate, more pieces) and every question is asked again.
  const [shortReason, setShortReason] = useState("");
  const content = JSON.stringify([
    customerId, date, locationId, isOld, oldBillNo, recordOnly, websiteRef, discountRs, payments,
    lines.map((l) => ({ ...l, lastHint: undefined })),
  ]);
  const [acked, setAcked] = useState<{ for: string; yes: Ack }>({ for: "", yes: {} });
  function proceed(kind: keyof Ack) {
    submit(acked.for === content ? { ...acked.yes, [kind]: true } : {});
  }
  function goBack() {
    clearWarnings();
    setAcked({ for: "", yes: {} });
  }

  return (
    <div className="space-y-6">
      <Panel pad>
        <div className={`grid grid-cols-1 gap-5 ${chooseLocation ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
          <div>
            <Label htmlFor="customer">Customer</Label>
            <Select
              id="customer"
              value={customerId}
              onChange={(e) => setCustomerId(e.target.value)}
            >
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.isCash ? "Cash Sale (walk-in)" : c.name}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="bill-date">{isQuote ? "Quotation date" : "Bill date"}</Label>
            <Input
              id="bill-date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="font-mono"
            />
            <p className="mt-1.5 text-[13px] text-ink-muted">
              {isQuote
                ? "A quotation moves no stock and adds nothing to the customer's balance."
                : isOld
                  ? "The date on the old paper bill."
                  : date === today
                  ? "Today. Change it to bill for a day the goods actually went out."
                  : "This bill, and the cash taken on it, will be recorded on this date."}
            </p>
          </div>
          {chooseLocation && (
            <div>
              <Label htmlFor="sell-from">Sell from</Label>
              <Select id="sell-from" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
                {locations.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </Select>
              <p className="mt-1.5 text-[13px] text-ink-muted">Stock shown below is what&apos;s in {locationName}.</p>
            </div>
          )}
        </div>

        {offerWebsite && (
          <div className="mt-5">
            <Label htmlFor="website-ref">Website order no. (only for an online order)</Label>
            <Input
              id="website-ref"
              value={websiteRef}
              onChange={(e) => setWebsiteRef(e.target.value)}
              placeholder="ABS-2026-1234"
              maxLength={40}
              className="font-mono sm:max-w-[240px]"
            />
          </div>
        )}

        {offerOld && (
          <div className={`mt-5 rounded-control border px-4 py-3 ${isOld ? "border-warn/40 bg-warn-soft" : "border-line"}`}>
            <label className="flex cursor-pointer items-start gap-2.5 text-[15px] font-medium text-ink">
              <input
                type="checkbox"
                checked={isOld}
                onChange={(e) => setIsOld(e.target.checked)}
                className="mt-1 h-4 w-4 accent-[var(--color-accent)]"
              />
              <span>
                Old bill — don&apos;t change stock
                <span className="block text-[13px] font-normal text-ink-muted">
                  For a paper bill from before this system. The goods already left, so no stock is taken out.
                </span>
              </span>
            </label>
            {isOld && (
              <div className="mt-3 grid grid-cols-1 gap-4 pl-6 sm:grid-cols-[220px_1fr]">
                <div>
                  <Label htmlFor="old-bill-no">Old bill number</Label>
                  <Input
                    id="old-bill-no"
                    value={oldBillNo}
                    onChange={(e) => setOldBillNo(e.target.value)}
                    placeholder="e.g. 1452"
                    maxLength={40}
                    className="font-mono"
                  />
                  <p className="mt-1.5 text-[13px] text-ink-muted">The number on the paper. Optional.</p>
                </div>
                <fieldset>
                  <legend className="mb-1.5 text-[13px] font-medium text-ink-muted">Money on this bill</legend>
                  <label className="flex cursor-pointer items-start gap-2 text-[15px] text-ink">
                    <input
                      type="radio"
                      name="old-money"
                      checked={!recordOnly}
                      onChange={() => setRecordOnly(false)}
                      className="mt-1 accent-[var(--color-accent)]"
                    />
                    <span>
                      Counts in accounts
                      <span className="block text-[13px] text-ink-muted">
                        Adds to the customer&apos;s balance and the sales reports, like a normal bill.
                      </span>
                    </span>
                  </label>
                  <label className="mt-1.5 flex cursor-pointer items-start gap-2 text-[15px] text-ink">
                    <input
                      type="radio"
                      name="old-money"
                      checked={recordOnly}
                      onChange={() => setRecordOnly(true)}
                      className="mt-1 accent-[var(--color-accent)]"
                    />
                    <span>
                      Record only
                      <span className="block text-[13px] text-ink-muted">
                        Saved and printable, but counts nowhere: no balance, no cash, not in reports.
                      </span>
                    </span>
                  </label>
                </fieldset>
              </div>
            )}
          </div>
        )}
      </Panel>

      {/* Items */}
      <Panel pad>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-semibold text-ink">Items</h2>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => setLines((p) => [...p, { ...emptyLine }])}
              className="px-3 py-1.5"
            >
              + Add line
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setLines((p) => [...p, { ...emptyCustom }])}
              className="px-3 py-1.5"
            >
              + Custom item
            </Button>
          </div>
        </div>

        <div className="space-y-5">
          {lines.map((l, i) => {
            // A stock line has no unit until a product is picked: show neutral labels
            // rather than defaulting to "pcs" (that read as "cost per piece" on feet goods).
            const unit: Unit | null =
              l.kind === "custom"
                ? (units.find((u) => u.id === l.unitId) ?? PIECE)
                : (products.find((p) => p.id === l.productId)?.unit ?? null);
            const removeBtn = (
              <Button
                type="button"
                variant="secondary"
                onClick={() => setLines((p) => (p.length === 1 ? p : p.filter((_, x) => x !== i)))}
                className="px-3 py-2"
                disabled={lines.length === 1}
                aria-label="Remove line"
              >
                ✕
              </Button>
            );
            const qtyInput = (
              <Input
                type="number"
                min={0}
                step={qtyStep(unit)}
                placeholder={unit ? `Qty (${unit.short})` : "Qty"}
                aria-label={unit ? `Quantity in ${unit.short}` : "Quantity"}
                value={l.qty}
                onChange={(e) => updateLine(i, { qty: e.target.value })}
              />
            );
            const rateInput = (
              <Input
                type="number"
                min={0}
                step="0.01"
                placeholder={unit ? `Rate/${unit.short} Rs` : "Rate Rs"}
                aria-label={unit ? `Rate per ${unit.name.toLowerCase()} in rupees` : "Rate in rupees"}
                value={l.isSample ? "" : l.rateRs}
                disabled={l.isSample}
                onChange={(e) => updateLine(i, { rateRs: e.target.value })}
              />
            );
            // Qty × rate, worked out as you type (client request 2026-12-12).
            const amountCell = (
              <div
                className="rounded-control bg-surface-alt px-3 py-2 text-right font-mono text-[15px] text-ink sm:bg-transparent sm:px-1"
                aria-label="Line amount"
                title="Quantity × rate"
              >
                <span className="mr-1 text-[12px] text-ink-muted sm:hidden">Amount</span>
                {l.isSample ? "Free" : amountOf(l) > 0 ? formatPKR(amountOf(l)) : "—"}
              </div>
            );

            if (l.kind === "custom") {
              return (
                <div key={i} className="rounded-control border border-dashed border-line-strong p-3">
                  <p className="mb-2 text-[13px] font-medium text-ink-muted">
                    Custom item — not from stock (e.g. bought from outside for this customer)
                  </p>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_110px_100px_120px_130px_auto] sm:items-center">
                    <Input
                      placeholder="Item name"
                      aria-label="Custom item name"
                      maxLength={120}
                      value={l.description}
                      onChange={(e) => updateLine(i, { description: e.target.value })}
                    />
                    <Select
                      value={l.unitId}
                      onChange={(e) => updateLine(i, { unitId: e.target.value })}
                      aria-label="Unit"
                    >
                      {units.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name}
                        </option>
                      ))}
                    </Select>
                    {qtyInput}
                    {rateInput}
                    {amountCell}
                    {removeBtn}
                  </div>
                  {offerPaidNow && (
                    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px]">
                      <label className="flex min-h-9 cursor-pointer items-center gap-2 font-medium text-ink">
                        <input
                          type="checkbox"
                          checked={l.paidNow}
                          onChange={(e) => updateLine(i, { paidNow: e.target.checked })}
                          className="h-4 w-4 accent-[var(--color-accent)]"
                        />
                        I paid for this item now
                      </label>
                      {l.paidNow && (
                        <div className="flex items-center gap-2">
                          <label htmlFor={`cost-from-${i}`} className="shrink-0 text-ink-muted">
                            Take it out of
                          </label>
                          <Select
                            id={`cost-from-${i}`}
                            value={l.paidFromId || accounts[0].id}
                            onChange={(e) => updateLine(i, { paidFromId: e.target.value })}
                            className="max-w-[260px]"
                          >
                            {accounts.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name}
                              </option>
                            ))}
                          </Select>
                        </div>
                      )}
                    </div>
                  )}
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                    <label htmlFor={`cost-${i}`} className="text-ink-muted">
                      Your cost per {(unit ?? PIECE).name.toLowerCase()}{" "}
                      {offerPaidNow && l.paidNow ? "(what you paid)" : "(optional, for profit)"}
                    </label>
                    <div className="w-36">
                      <Input
                        id={`cost-${i}`}
                        type="number"
                        min={0}
                        step="0.01"
                        placeholder="Rs"
                        value={l.costRs}
                        onChange={(e) => updateLine(i, { costRs: e.target.value })}
                      />
                    </div>
                  </div>
                  {offerPaidNow && l.paidNow && (
                    <p className="mt-2 text-[13px] text-ink-muted">
                      {costOf(l) > 0 ? (
                        <>
                          <span className="font-mono text-ink">{formatPKR(costOf(l))}</span> comes out of{" "}
                          {accounts.find((a) => a.id === (l.paidFromId || accounts[0].id))?.name ?? "that account"} when you save.
                        </>
                      ) : (
                        "Enter the quantity and your cost: that amount comes out when you save."
                      )}{" "}
                      Don&apos;t tick this if you also enter it on the Purchases page, or it is taken twice.
                    </p>
                  )}
                </div>
              );
            }

            const product = productsAt.find((p) => p.id === l.productId);
            return (
              <div key={i} className="rounded-control border border-line p-3">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_110px_120px_130px_auto] sm:items-center">
                  <ProductPicker
                    products={productsAt}
                    value={l.productId}
                    onChange={(id) => onProductChange(i, id)}
                  />
                  {qtyInput}
                  {rateInput}
                  {amountCell}
                  {removeBtn}
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-4 text-xs">
                  <label className="flex items-center gap-1.5 text-ink-muted">
                    <input
                      type="checkbox"
                      checked={l.isSample}
                      onChange={(e) => updateLine(i, { isSample: e.target.checked })}
                    />
                    Free sample / bonus
                  </label>
                  {product && (product.colors?.length ?? 0) > 0 && (
                    <LineColorSelect product={product} value={l.colorId} onChange={(colorId) => updateLine(i, { colorId })} />
                  )}
                  {product && typeof product.stock === "number" && (
                    <span className="text-ink-muted">
                      {chooseLocation ? `In ${locationName}:` : "In stock:"}{" "}
                      {l.colorId
                        ? formatQtyUnit(product.colorStock?.[l.colorId] ?? 0, product.unit)
                        : formatQtyUnit(product.stock, product.unit)}
                    </span>
                  )}
                  {l.lastHint && <span className="text-ink-muted">{l.lastHint}</span>}
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-4 space-y-2 border-t border-line pt-4 text-base">
          <div className="flex justify-between text-[15px]">
            <span className="text-ink-muted">Subtotal</span>
            <span className="font-mono text-ink">{formatPKR(linesPaisa)}</span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[15px]">
            <label htmlFor="discount-rs" className="text-ink-muted">
              Discount
            </label>
            <div className="flex items-center gap-2">
              <div className="flex w-32 items-center gap-1">
                <span className="text-ink-muted">Rs</span>
                <Input
                  id="discount-rs"
                  type="number"
                  min={0}
                  step="0.01"
                  placeholder="0"
                  aria-label="Discount in rupees"
                  className={numInputClass}
                  value={discountRs}
                  onChange={(e) => setDiscountRs(e.target.value)}
                />
              </div>
              <span className="w-32 text-right font-mono text-ink">
                {discountPaisa > 0 ? `− ${formatPKR(discountPaisa)}` : "—"}
              </span>
            </div>
          </div>
          {discountTooBig && <p className="text-[13px] text-bad">The discount can&apos;t be more than the bill.</p>}
          <div className="flex justify-between border-t border-line pt-2">
            <span className="font-medium text-ink-muted">{isQuote ? "Quotation total" : "Bill total"}</span>
            <span className="font-semibold text-ink">{formatPKR(totalPaisa)}</span>
          </div>
        </div>
      </Panel>

      {/* Payments — split supported. On a quotation these are the terms only:
          nothing is recorded until it becomes a bill. A record-only old bill
          takes no payment at all. */}
      {!(isOld && recordOnly) && (
        <Panel pad>
          <div className="mb-1 flex items-center justify-between">
            <h2 className="font-semibold text-ink">Payment</h2>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setPayments((p) => [...p, { ...emptyPay }])}
              className="px-3 py-1.5"
            >
              + Split payment
            </Button>
          </div>
          <p className="mb-3 text-[13px] text-ink-muted">
            {isQuote
              ? "What the customer will pay when they order, and how. The rest is shown as going on udhaar. Nothing is recorded until the quotation becomes a bill."
              : "Enter what the customer pays now. Leave blank (or pay less than the total) and the rest goes on their udhaar account."}
          </p>

          <div className="space-y-3">
            {payments.map((p, i) => (
              <div key={i} className="rounded-control border border-line p-3">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-[140px_1fr_auto] sm:items-center">
                  <Select
                    value={p.method}
                    onChange={(e) => updatePay(i, { method: e.target.value as Pay["method"], accountId: "" })}
                    aria-label="Payment method"
                  >
                    <option value="CASH">Cash</option>
                    <option value="ONLINE">Online transfer</option>
                    <option value="CHEQUE">Cheque</option>
                  </Select>
                  <Input
                    type="number"
                    min={0}
                    step="0.01"
                    placeholder="Amount Rs"
                    value={p.amountRs}
                    onChange={(e) => updatePay(i, { amountRs: e.target.value })}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setPayments((prev) => (prev.length === 1 ? prev : prev.filter((_, x) => x !== i)))}
                    className="px-3 py-2"
                    disabled={payments.length === 1}
                  >
                    ✕
                  </Button>
                </div>
                {!isQuote && p.method !== "CHEQUE" && accounts.filter((a) => a.kind === (p.method === "CASH" ? "CASH" : "BANK")).length > 1 && (
                  <div className="mt-2 flex items-center gap-2">
                    <label htmlFor={`pay-acct-${i}`} className="text-[13px] text-ink-muted">
                      {p.method === "CASH" ? "Into" : "Transferred to"}
                    </label>
                    <Select
                      id={`pay-acct-${i}`}
                      value={p.accountId || accounts.find((a) => a.kind === (p.method === "CASH" ? "CASH" : "BANK"))?.id}
                      onChange={(e) => updatePay(i, { accountId: e.target.value })}
                      className="max-w-[260px]"
                    >
                      {accounts
                        .filter((a) => a.kind === (p.method === "CASH" ? "CASH" : "BANK"))
                        .map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                    </Select>
                  </div>
                )}
                {p.method === "CHEQUE" && (
                  <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <Input placeholder="Cheque number" value={p.chequeNumber} onChange={(e) => updatePay(i, { chequeNumber: e.target.value })} />
                    <Input placeholder="Bank" value={p.chequeBank} onChange={(e) => updatePay(i, { chequeBank: e.target.value })} />
                    <Input type="date" value={p.chequeDate} onChange={(e) => updatePay(i, { chequeDate: e.target.value })} />
                  </div>
                )}
              </div>
            ))}
          </div>

          {reissue?.cheques?.map((c, i) => (
            <p key={i} className="mt-3 text-[13px] text-warn">
              {c.cleared
                ? `Cheque ${c.number} was marked cleared on the old bill. Saving takes its money back out of the account and puts the cheque back to pending on the new bill, so mark it cleared again on the Cheques page.`
                : `Cheque ${c.number} moves to the new bill and stays pending. The old bill's entry on the Cheques page is marked bounced.`}
            </p>
          ))}

          <div className="mt-4 space-y-1 border-t border-line pt-4 text-sm">
            <div className="flex justify-between">
              <span className="text-ink-muted">{isQuote ? "Pays on order" : "Paying now"}</span>
              <span className="font-medium">{formatPKR(paidPaisa)}</span>
            </div>
            <div className="flex justify-between text-base">
              <span className="font-medium text-ink-muted">Goes on udhaar</span>
              <span className={`font-semibold ${udhaarPaisa > 0 ? "text-warn" : "text-ink"}`}>
                {formatPKR(udhaarPaisa)}
              </span>
            </div>
          </div>
          {!isQuote && selectedCustomer?.isCash && udhaarPaisa >= 100 && (
            <p className="pt-1 text-[13px] text-bad">
              A Cash Sale (walk-in) must be paid in full. To sell on credit, pick the customer instead.
            </p>
          )}
        </Panel>
      )}

      {/* Warnings */}
      {shortStock && (
        <Panel className="border-bad/30 bg-bad-soft p-4">
          <p className="text-[15px] font-semibold text-bad">Not enough stock</p>
          <ul className="mt-1 list-disc pl-5 text-[15px] text-bad">
            {shortStock.map((s) => (
              <li key={`${s.productId}:${s.colorId ?? ""}`}>
                {s.name}: asking for {formatQtyUnit(s.requested, s.unit)}, only{" "}
                <strong>{formatQtyUnit(s.available, s.unit)}</strong> {chooseLocation ? `in ${s.location}` : "in stock"}
                {s.elsewhere.length > 0 && (
                  <span className="text-ink">
                    {" "}
                    — {s.elsewhere.map((e) => `${e.location} has ${formatQtyUnit(e.available, s.unit)}`).join(", ")}: transfer it
                    first, or sell from there
                  </span>
                )}
              </li>
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button type="button" onClick={() => splitFromOutside(shortStock)} disabled={pending}>
              Use what&apos;s in stock + add the rest from outside
            </Button>
            <Button type="button" variant="secondary" onClick={goBack}>
              Go back
            </Button>
          </div>
          {isOwner && (
            // Owner only, with a reason that goes in the activity log: selling
            // what isn't on the shelf makes stock negative (accounting P10).
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-bad/20 pt-3">
              <Input
                className="max-w-sm"
                placeholder="Reason (e.g. goods arrived, purchase not entered yet)"
                aria-label="Reason for selling more than is in stock"
                value={shortReason}
                onChange={(e) => setShortReason(e.target.value)}
              />
              <Button
                type="button"
                variant="danger"
                onClick={() => proceed("shortStock")}
                disabled={pending || shortReason.trim().length < 3}
              >
                Sell anyway (stock goes negative)
              </Button>
            </div>
          )}
        </Panel>
      )}

      {belowCost && (
        <Panel className="border-warn/30 bg-warn-soft p-4">
          <p className="text-[15px] font-semibold text-warn">Warning: below cost — {belowCost.join(", ")}</p>
          <p className="mt-1 text-[15px] text-ink">One or more lines are priced below cost. Save anyway?</p>
          <div className="mt-3 flex gap-2">
            <Button type="button" variant="danger" onClick={() => proceed("belowCost")} disabled={pending}>
              Save anyway
            </Button>
            <Button type="button" variant="secondary" onClick={goBack}>
              Go back
            </Button>
          </div>
        </Panel>
      )}

      {creditWarning && (
        <Panel className="border-warn/30 bg-warn-soft p-4">
          <p className="text-[15px] font-semibold text-warn">Over credit limit</p>
          <p className="mt-1 text-[15px] text-ink">{creditWarning}</p>
          <div className="mt-3 flex gap-2">
            <Button type="button" variant="danger" onClick={() => proceed("overLimit")} disabled={pending}>
              Approve anyway
            </Button>
            <Button type="button" variant="secondary" onClick={goBack}>
              Go back
            </Button>
          </div>
        </Panel>
      )}

      {websiteWarning && (
        <Panel className="border-warn/30 bg-warn-soft p-4">
          <p className="text-[15px] font-semibold text-warn">Check the website order</p>
          <p className="mt-1 text-[15px] text-ink">{websiteWarning}</p>
          <div className="mt-3 flex gap-2">
            <Button type="button" variant="danger" onClick={() => proceed("website")} disabled={pending}>
              Save anyway
            </Button>
            <Button type="button" variant="secondary" onClick={goBack}>
              Go back
            </Button>
          </div>
        </Panel>
      )}

      {oldMoney && (
        <Panel className="border-warn/30 bg-warn-soft p-4">
          <p className="text-[15px] font-semibold text-warn">This money may already be counted</p>
          <p className="mt-1 text-[15px] text-ink">{oldMoney}</p>
          <div className="mt-3 flex gap-2">
            <Button type="button" variant="danger" onClick={() => proceed("oldMoney")} disabled={pending}>
              It was not counted, save
            </Button>
            <Button type="button" variant="secondary" onClick={goBack}>
              Go back
            </Button>
          </div>
        </Panel>
      )}

      {quoteWarning && (
        <Panel className="border-warn/30 bg-warn-soft p-4">
          <p className="text-[15px] font-semibold text-warn">Different customer</p>
          <p className="mt-1 text-[15px] text-ink">{quoteWarning} Is that right?</p>
          <div className="mt-3 flex gap-2">
            <Button type="button" variant="danger" onClick={() => proceed("quoteCustomer")} disabled={pending}>
              Yes, save
            </Button>
            <Button type="button" variant="secondary" onClick={goBack}>
              Go back
            </Button>
          </div>
        </Panel>
      )}

      {sameOldBill && (
        <Panel className="border-warn/30 bg-warn-soft p-4">
          <p className="text-[15px] font-semibold text-warn">This old bill may already be entered</p>
          <p className="mt-1 text-[15px] text-ink">{sameOldBill}</p>
          <div className="mt-3 flex gap-2">
            <Button type="button" variant="danger" onClick={() => proceed("sameOldBill")} disabled={pending}>
              It is a different bill, save
            </Button>
            <Button type="button" variant="secondary" onClick={goBack}>
              Go back
            </Button>
          </div>
        </Panel>
      )}

      {notice && <p className="text-[13px] text-ok">{notice}</p>}
      {error && <p className="text-[13px] text-bad">{error}</p>}

      {/* Running totals travel with the form — you never scroll up to check the
          bill total before saving (design/DESIGN.md, sticky action bar). */}
      {!shortStock && !belowCost && !creditWarning && !websiteWarning && !oldMoney && !quoteWarning && !sameOldBill && (
        <StickyActionBar>
          <div className="flex flex-wrap items-baseline gap-x-8 gap-y-2">
            <TotalReadout label={isQuote ? "Quotation total" : "Bill total"} value={formatPKR(totalPaisa)} />
            {isOld && recordOnly ? (
              <TotalReadout label="Record only" value="counts nowhere" />
            ) : (
              <TotalReadout
                label="On udhaar"
                value={formatPKR(udhaarPaisa)}
                tone={udhaarPaisa > 0 ? "warn" : "ink"}
              />
            )}
          </div>
          <div className="flex gap-2.5">
            <Button type="button" variant="secondary" onClick={() => router.push(fromWebsite ? `/online-orders/${fromWebsite.ref}` : isQuote || fromQuote ? "/quotations" : "/billing")}>
              Cancel
            </Button>
            <Button type="button" onClick={() => submit()} disabled={pending}>
              {pending
                ? "Saving…"
                : isQuote
                  ? quote
                    ? `Update quotation Q-${quote.number}`
                    : "Save quotation & print"
                  : edit
                    ? `Update bill #${edit.number}`
                    : reissue
                      ? `Re-issue bill #${reissue.number}`
                      : fromQuote
                      ? `Make bill from Q-${fromQuote.number}`
                      : isOld
                        ? "Save old bill & print"
                        : "Save & print"}
            </Button>
          </div>
        </StickyActionBar>
      )}
    </div>
  );
}
