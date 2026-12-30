/**
 * Verification for website orders: the tally rules, the order number on a bill, the
 * suggestions, starting a bill from an order, and saving orders without repeats.
 *
 *   npm run verify:online-orders
 *
 * The rules are pure and always run. Saving is only tested on a LOCAL database,
 * because the shipped function writes on its own connection and can't be rolled back;
 * its rows are removed again.
 */
import "dotenv/config";

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
process.env.DATABASE_URL = url;
const isLocal = !!url && ["localhost", "127.0.0.1", "::1"].includes(new URL(url).hostname);

const { cleanRef, suggestBills, suggestProducts, tallyOrder } = await import("../src/lib/website/tally.js");
const { orderSeed } = await import("../src/lib/website/bill-seed.js");
const { countsToSend } = await import("../src/lib/website/stock-copy.js");
const { websiteOrigin } = await import("../src/lib/website/client.js");
type Order = Parameters<typeof tallyOrder>[0];
type Bill = Parameters<typeof tallyOrder>[1][number];
type Line = Bill["items"][number];

let failed = 0;
let passed = 0;
function check(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) passed++;
  else failed++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
}

const now = new Date("2026-12-20T10:00:00Z");
const DRILL = { code: "PRD-1", brand: "INGCO", model: "ID6508", name: "Drill", qty: 2, unitPricePaisa: 500_000 };
const SAW = { code: "PRD-2", brand: "WADFOW", model: "WCS1", name: "Saw", qty: 1, unitPricePaisa: 300_000 };
const order = (over: Partial<Order> = {}): Order => ({
  ref: "ABS-2026-1234",
  status: "CONFIRMED",
  payment: "COD",
  customerPhone: "03001234567",
  shippingPaisa: 35_000,
  totalPaisa: 1_335_000,
  discountPaisa: 0,
  refundedPaisa: 0,
  placedAt: new Date("2026-12-20T08:00:00Z"),
  items: [DRILL, SAW],
  slips: [],
  closedReason: null,
  acceptedMark: null,
  ...over,
});
const line = (productId: string | null, qty: number, rate: number, description: string | null = null): Line => ({ productId, description, qtyMilli: qty * 1000, ratePaisa: rate, isSample: false });
const RIGHT = [line("drill", 2, 500_000), line("saw", 1, 300_000), line(null, 1, 35_000, "Delivery charge")];
const bill = (over: Partial<Bill> = {}): Bill => ({ number: 7, status: "ACTIVE", customerPhone: "0300-1234567", isCashCustomer: false, discountPaisa: 0, items: RIGHT, paidBy: [], returnedPaisa: 0, ...over });
const matches = new Map([
  ["PRD-1", { productId: "drill", stockMilli: 5000 }],
  ["PRD-2", { productId: "saw", stockMilli: 5000 }],
]);
const t = (o: Order, b: Bill[], m = matches) => tallyOrder(o, b, m, now);
const kinds = (x: ReturnType<typeof t>) => x.conflicts.map((c) => c.kind);

// --- The states ---
check("no bill: not entered", [t(order(), []).state, kinds(t(order(), []))], ["OPEN", []]);
check("right bill: matching", [t(order(), [bill()]).state, kinds(t(order(), [bill()]))], ["MATCH", []]);
check("cancelled, no bill: nothing to do", t(order({ status: "CANCELLED" }), []).state, "CLOSED");
check("marked not needed", t(order({ closedReason: "Test order" }), []).state, "CLOSED");
check("record-only bill counts as entered", t(order(), [bill({ status: "RECORD" })]).state, "MATCH");
check("late after a day", t(order({ placedAt: new Date("2026-12-18T08:00:00Z") }), []).late, true);
check("not late while the website has not confirmed it", t(order({ status: "PENDING", placedAt: new Date("2026-12-18T08:00:00Z") }), []).late, false);

// --- Differences ---
check("wrong quantity", kinds(t(order(), [bill({ items: [line("drill", 1, 500_000), RIGHT[1], RIGHT[2]] })])), ["Total", "Items"]);
check("item missing", kinds(t(order(), [bill({ items: [RIGHT[0], RIGHT[2]] })])), ["Total", "Items"]);
check("wrong price", kinds(t(order(), [bill({ items: [line("drill", 2, 450_000), RIGHT[1], RIGHT[2]] })])), ["Total", "Price"]);
check("prices wrong but same total", kinds(t(order(), [bill({ items: [line("drill", 2, 450_000), line("saw", 1, 400_000), RIGHT[2]] })])), ["Price", "Price"]);
check("extra item", kinds(t(order(), [bill({ items: [...RIGHT, line("other", 1, 10_000)] })])), ["Total", "Items"]);
check("no delivery on the bill", kinds(t(order(), [bill({ items: RIGHT.slice(0, 2) })])), ["Total", "Delivery"]);
check("discount", kinds(t(order(), [bill({ discountPaisa: 50_000 })])), ["Total", "Discount"]);
const cheaper = order({ discountPaisa: 50_000, totalPaisa: 1_285_000 });
check("the same discount on both", [t(cheaper, [bill({ discountPaisa: 50_000 })]).state, kinds(t(cheaper, [bill({ discountPaisa: 50_000 })]))], ["MATCH", []]);
check("discount forgotten on the bill", kinds(t(cheaper, [bill()])), ["Total", "Discount"]);
check("under a rupee is rounding", kinds(t(order({ totalPaisa: 1_335_050 }), [bill()])), []);
check("part returned", kinds(t(order(), [bill({ returnedPaisa: 300_000 })])), ["Return"]);
check("returned here and given back on the website", kinds(t(order({ refundedPaisa: 300_000 }), [bill({ returnedPaisa: 300_000 })])), []);
check("given back on the website only", kinds(t(order({ refundedPaisa: 300_000 }), [bill()])), ["Return"]);
check("given back, but not the same amount", kinds(t(order({ refundedPaisa: 200_000 }), [bill({ returnedPaisa: 300_000 })])), ["Return"]);
check("entered twice", kinds(t(order(), [bill(), bill({ number: 8 })])).includes("Entered twice"), true);
check("two bills that make one order", t(order(), [bill({ items: [RIGHT[0]] }), bill({ number: 8, items: RIGHT.slice(1) })]).state, "MATCH");
check("cancelled online, bill still active", kinds(t(order({ status: "CANCELLED" }), [bill()])), ["Cancelled"]);
check("cancelled online, all returned", t(order({ status: "CANCELLED" }), [bill({ returnedPaisa: 1_335_000 })]).state, "CLOSED");
check("bill voided, order still open", [t(order(), [bill({ status: "VOIDED" })]).state, kinds(t(order(), [bill({ status: "VOIDED" })]))], ["OPEN", ["Voided"]]);
check("not enough stock", kinds(t(order(), [], new Map([...matches, ["PRD-1", { productId: "drill", stockMilli: 1000 }]]))), ["Stock"]);
check("another phone is a note, not a conflict", [t(order(), [bill({ customerPhone: "03219999999" })]).state, t(order(), [bill({ customerPhone: "03219999999" })]).notes.map((n) => n.kind)], ["MATCH", ["Customer"]]);
check("bank order paid in cash is a note", t(order({ payment: "BANK" }), [bill({ paidBy: ["CASH"] })]).notes.map((n) => n.kind), ["Payment"]);

check("JazzCash order paid in cash is a note", t(order({ payment: "JAZZCASH" }), [bill({ paidBy: ["CASH"] })]).notes.map((n) => n.kind), ["Payment"]);
check("JazzCash order paid online is right", t(order({ payment: "JAZZCASH" }), [bill({ paidBy: ["ONLINE"] })]).notes, []);

// --- Unmatched items ---
const none = new Map<string, { productId: string; stockMilli: number }>();
check("custom line that names the code", kinds(t(order(), [bill({ items: [line(null, 2, 500_000, "Drill (PRD-1)"), line(null, 1, 300_000, "WADFOW WCS1 saw"), RIGHT[2]] })], none)), []);
check("can't check: a note, not a conflict", [kinds(t(order(), [bill()], none)), t(order(), [bill()], none).notes.map((n) => n.kind)], [[], ["Can't check"]]);
const two = [DRILL, { ...DRILL, code: "PRD-3", model: "ID6508-R", qty: 1 }];
check("two website items, one product here", kinds(t(order({ items: two, shippingPaisa: 0, totalPaisa: 1_500_000 }), [bill({ items: [line("drill", 3, 500_000)] })], new Map([...matches, ["PRD-3", { productId: "drill", stockMilli: 9000 }]]))), []);

// --- DC slips ---
const slip = (qty: number, cancelled = false) => ({ number: 3, madeAt: now.toISOString(), cancelled, items: [{ code: "PRD-1", qty }] });
check("sent, no bill", kinds(t(order({ slips: [slip(2)] }), [])), ["Sent, no bill"]);
check("cancelled slip is ignored", kinds(t(order({ slips: [slip(2, true)] }), [])), []);
check("sent more than billed", kinds(t(order({ slips: [slip(2)] }), [bill({ items: [line("drill", 1, 500_000), RIGHT[1], RIGHT[2]] })])), ["Total", "Items", "DC slip"]);

// --- Accepting a difference ---
const short = [bill({ items: RIGHT.slice(0, 2) })];
const mark = t(order(), short).mark;
check("accepted: matching", [t(order({ acceptedMark: mark }), short).state, t(order({ acceptedMark: mark }), short).accepted], ["MATCH", true]);
check("accepted, then something else changed: back as a conflict", t(order({ acceptedMark: mark, totalPaisa: 1_400_000 }), short).state, "DIFF");

// --- Order numbers ---
check(
  "order numbers",
  ["", " abs-2026-1234 ", "2026-1234", "abs 2026 1234", "ABS20261234", "1234", "ABS-26-1", "hello"].map(cleanRef),
  ["", "ABS-2026-1234", "ABS-2026-1234", "ABS-2026-1234", "ABS-2026-1234", null, null, null]
);

// --- Suggestions ---
const dated = (over: Partial<Bill>) => ({ ...bill(over), date: new Date("2026-12-20T09:00:00Z") });
check("hidden customer details are not compared", [t(order({ customerPhone: "" }), [bill()]).state, t(order({ customerPhone: "" }), [bill()]).notes], ["MATCH", []]);
check("suggested bills, best first", suggestBills(order(), [dated({ number: 1, customerPhone: null, items: [line("other", 1, 5)] }), dated({ number: 2, customerPhone: null }), dated({ number: 3 })], matches).map((s) => s.bill.number), [3, 2]);
const ours = [
  { id: "a", code: "PRD-1", name: "Hammer", model: "HM1", brand: { name: "Total" } },
  { id: "b", code: "X-9", name: "Drill", model: "ID-6508", brand: { name: "Ingco" } },
  { id: "c", code: "PRD-2", name: "Saw", model: "WCS1", brand: { name: "Wadfow" } },
];
const sug = suggestProducts([DRILL, SAW, { code: "PRD-9", brand: "NOBODY", model: "ZZ99" }], ours);
check("same code, other product: brand and model win", sug.get("PRD-1"), { productId: "b", sure: true, why: "Same brand and model" });
check("same code and model", sug.get("PRD-2"), { productId: "c", sure: true, why: "Same code and model" });
check("nothing alike", sug.has("PRD-9"), false);
check("same code but another model is never sure", suggestProducts([{ code: "PRD-1", brand: "INGCO", model: "QQ77" }], ours).get("PRD-1")?.sure, false);

// --- A bill started from the order ---
const products = [
  { id: "drill", category: null, colors: [{ color: { id: "red", name: "Red" } }] },
  { id: "saw", category: null, colors: [] },
] as unknown as Parameters<typeof orderSeed>[3];
const seedLines = (bills: Bill[], m = matches) => orderSeed(order(), bills, m, products, "c", "2026-12-20").lines.map((l) => [l.productId ?? l.description, l.colorId, l.qty, l.rateRs]);
check("whole order", seedLines([]), [["drill", "red", 2, 5000], ["saw", null, 1, 3000], ["Delivery charge", null, 1, 350]]);
check("only what is left", seedLines([bill({ items: [line("drill", 1, 500_000), RIGHT[2]] })]), [["drill", "red", 1, 5000], ["saw", null, 1, 3000]]);
check("voided bill does not count", seedLines([bill({ status: "VOIDED" })]).length, 3);
check("unmatched items are custom lines", seedLines([], none).slice(0, 2).map((l) => l[0]), ["INGCO ID6508 Drill (PRD-1)", "WADFOW WCS1 Saw (PRD-2)"]);
const made = orderSeed(order(), [], none, products, "c", "2026-12-20");
const asBill = bill({ items: made.lines.map((l) => ({ productId: l.productId, description: l.description, qtyMilli: l.qty * 1000, ratePaisa: Math.round(l.rateRs * 100), isSample: false })) });
check("a bill made that way tallies", [t(order(), [asBill], none).state, kinds(t(order(), [asBill], none))], ["MATCH", []]);

check("the bill starts with the order's discount", orderSeed(cheaper, [], matches, products, "c", "2026-12-20").discountRs, 500);
check("a discount already given is not given twice", orderSeed(cheaper, [bill({ items: [RIGHT[0]], discountPaisa: 50_000 })], matches, products, "c", "2026-12-20").discountRs, undefined);

// --- Stock counts to the website ---
const web = (code: string, productId: string, stockQty: number) => ({ code, productId, stockQty });
check("only counts that differ, less what is kept for the counter", countsToSend([web("A", "a", 5), web("B", "b", 3), web("C", "c", 9)], new Map([["a", 5000], ["b", 5000], ["c", 1500]]), 2), {
  shared: 0,
  counts: [{ code: "A", was: 5, qty: 3 }, { code: "C", was: 9, qty: 0 }],
});
check("never below zero, and nothing known means none", countsToSend([web("A", "a", 1), web("B", "b", 1)], new Map([["a", -4000]]), 0).counts.map((c) => c.qty), [0, 0]);
check("two website products that are one here are left out", countsToSend([web("A", "a", 0), web("B", "a", 0), web("C", "c", 0)], new Map([["a", 5000], ["c", 1000]]), 0), { shared: 2, counts: [{ code: "C", was: 0, qty: 1 }] });
// Whatever the numbers: the website never offers more whole pieces than are free.
let over = 0;
for (let n = 0; n < 20_000; n++) {
  const rnd = (max: number) => Math.floor(Math.random() * max);
  const rows = Array.from({ length: 1 + rnd(6) }, (_, i) => web(`W${i}`, `p${rnd(6)}`, rnd(8)));
  const free = new Map(rows.map((x) => [x.productId, rnd(12_000) - 3000]));
  const keep = rnd(4);
  const sent = countsToSend(rows, free, keep);
  const after = new Map<string, number>();
  for (const c of sent.counts) after.set(rows.find((x) => x.code === c.code)!.productId, (after.get(rows.find((x) => x.code === c.code)!.productId) ?? 0) + c.qty);
  for (const [id, q] of after) if (q < 0 || (q > 0 && (q + keep) * 1000 > free.get(id)!)) over++;
}
check("20,000 random shops: never more than what is free", over, 0);

// --- The website address ---
check("addresses", ["example.com", "https://example.com/admin", "http://example.com", "http://localhost:3045", "javascript:alert(1)", "https://user:pw@example.com"].map(websiteOrigin), [
  "https://example.com",
  "https://example.com",
  null,
  "http://localhost:3045",
  null,
  null,
]);

// --- Saving, on a local database only ---
if (!isLocal) {
  console.log("Saving orders: skipped, because this is not a local database.");
} else {
  const { saveOrders } = await import("../src/lib/website/sync.js");
  const { prisma } = await import("../src/lib/prisma.js");
  const ref = "ABS-1999-0001";
  const data = (status: string, updatedAt: string) => ({
    ref, status, fulfilment: "DELIVERY", payment: "COD", customerName: "Test", customerPhone: "03001234567", city: "Karachi", address: "Test", note: "",
    subtotalPaisa: 1, shippingPaisa: 0, totalPaisa: 1, discountPaisa: 0, paidPaisa: 0, refundedPaisa: 0, courier: "", tracking: "", placedAt: "1999-01-01T00:00:00.000Z", updatedAt, items: [DRILL], slips: [],
  });
  const read = () => prisma.websiteOrder.findMany({ where: { ref }, select: { status: true, tallyNote: true } });
  try {
    check("a new order is added", await saveOrders([data("PENDING", "1999-01-01T00:00:00.000Z")] as never), 1);
    check("the same order again adds nothing", await saveOrders([data("PENDING", "1999-01-01T00:00:00.000Z")] as never), 0);
    await prisma.websiteOrder.update({ where: { ref }, data: { tallyNote: "ours" } });
    await saveOrders([data("CONFIRMED", "1999-01-02T00:00:00.000Z")] as never);
    check("a change updates it and keeps our note", await read(), [{ status: "CONFIRMED", tallyNote: "ours" }]);
    await saveOrders([data("PENDING", "1999-01-01T00:00:00.000Z")] as never);
    check("an older copy never overwrites a newer one", (await read())[0].status, "CONFIRMED");
    await saveOrders([{ ...data("CONFIRMED", "1999-01-02T00:00:00.000Z"), customerName: "Customer 0001", customerPhone: "" }] as never);
    check("a key that hides customer details removes the ones we had", (await prisma.websiteOrder.findUnique({ where: { ref }, select: { customerName: true, customerPhone: true, tallyNote: true } })), { customerName: "Customer 0001", customerPhone: "", tallyNote: "ours" });
  } finally {
    await prisma.websiteOrder.deleteMany({ where: { ref } });
    await prisma.$disconnect();
  }
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
