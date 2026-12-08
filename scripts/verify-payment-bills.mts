// Pure checks for settleBills (client request 2026-12-08): payments received
// against bills settle those bills first; everything else is free credit for
// the opening balance and then the oldest bills. No database.
//   npx tsx scripts/verify-payment-bills.mts
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgresql://unused:unused@localhost:1/unused";
const { settleBills } = await import("../src/lib/receivables.ts");

let n = 0;
function check(name: string, fn: () => void) {
  fn();
  n++;
  console.log(`ok ${n} - ${name}`);
}

const bills = [
  { id: "b1", outstanding: 10_000 },
  { id: "b2", outstanding: 20_000 },
  { id: "b3", outstanding: 15_000 },
  { id: "b4", outstanding: 5_000 },
];
const none = new Map<string, number>();

check("no links = oldest first (old behaviour)", () => {
  const { paid, openingLeft } = settleBills(0, bills, none, 25_000);
  assert.deepEqual([...paid], [["b1", 10_000], ["b2", 15_000]]);
  assert.equal(openingLeft, 0);
});

check("opening balance is settled before bills when unlinked", () => {
  const { paid, openingLeft } = settleBills(8_000, bills, none, 12_000);
  assert.equal(openingLeft, 0);
  assert.deepEqual([...paid], [["b1", 4_000]]);
});

check("lump sum against bills 1-4 pays exactly those bills", () => {
  const linked = new Map([["b1", 10_000], ["b2", 20_000], ["b3", 15_000], ["b4", 5_000]]);
  const { paid } = settleBills(0, bills, linked, 50_000);
  assert.deepEqual([...paid], [["b1", 10_000], ["b2", 20_000], ["b3", 15_000], ["b4", 5_000]]);
});

check("linked to bill 3 only: bill 3 paid, bill 1 untouched", () => {
  const { paid } = settleBills(0, bills, new Map([["b3", 15_000]]), 15_000);
  assert.deepEqual([...paid], [["b3", 15_000]]);
});

check("bill 4 removed, kept as advance: advance falls to the oldest unpaid bill", () => {
  // 50,000 paid; bills 2 and 3 linked, bill 4's 5,000 and 10,000 more unlinked.
  const linked = new Map([["b2", 20_000], ["b3", 15_000]]);
  const { paid } = settleBills(0, bills, linked, 50_000);
  assert.equal(paid.get("b2"), 20_000);
  assert.equal(paid.get("b3"), 15_000);
  assert.equal(paid.get("b1"), 10_000); // oldest gets the advance first
  assert.equal(paid.get("b4"), 5_000);
});

check("bill 4 removed, payment reduced: bill 4 owes again", () => {
  const linked = new Map([["b1", 10_000], ["b2", 20_000], ["b3", 15_000]]);
  const { paid } = settleBills(0, bills, linked, 45_000);
  assert.equal(paid.get("b4"), undefined);
});

check("link to a bill that is gone (voided) becomes free credit", () => {
  const { paid } = settleBills(0, bills, new Map([["voided", 7_000]]), 7_000);
  assert.deepEqual([...paid], [["b1", 7_000]]);
});

check("link larger than what the bill owes: the extra is free credit", () => {
  const { paid } = settleBills(0, bills, new Map([["b4", 9_000]]), 9_000);
  assert.equal(paid.get("b4"), 5_000);
  assert.equal(paid.get("b1"), 4_000);
});

check("linked money skips the opening balance; unlinked money does not", () => {
  const { paid, openingLeft } = settleBills(6_000, bills, new Map([["b2", 20_000]]), 23_000);
  assert.equal(paid.get("b2"), 20_000);
  assert.equal(openingLeft, 3_000);
  assert.equal(paid.get("b1"), undefined);
});

check("total paid never exceeds total credit", () => {
  const linked = new Map([["b1", 10_000], ["b3", 15_000]]);
  const { paid, openingLeft } = settleBills(1_000, bills, linked, 30_000);
  const sum = [...paid.values()].reduce((s, v) => s + v, 0) + (1_000 - openingLeft);
  assert.equal(sum, 30_000);
});

console.log(`\n${n} checks passed`);
