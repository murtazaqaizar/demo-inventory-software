/**
 * What a group of cheques adds up to, received and issued apart. A bounced
 * cheque paid nobody, so it is left out and counted on its own.
 */
export function chequeTotals(cheques: { direction: "RECEIVED" | "ISSUED"; status: "PENDING" | "CLEARED" | "BOUNCED"; amountPaisa: number }[]) {
  const sum = (list: typeof cheques) => list.reduce((s, c) => s + c.amountPaisa, 0);
  const good = cheques.filter((c) => c.status !== "BOUNCED");
  const bounced = cheques.filter((c) => c.status === "BOUNCED");
  return {
    inPaisa: sum(good.filter((c) => c.direction === "RECEIVED")),
    outPaisa: sum(good.filter((c) => c.direction === "ISSUED")),
    bouncedCount: bounced.length,
    bouncedPaisa: sum(bounced),
  };
}
