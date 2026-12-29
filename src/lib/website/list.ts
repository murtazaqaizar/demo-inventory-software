// The Online Orders list and its export: the same search, dates and tabs.
import type { Prisma } from "@/generated/prisma/client";
import { dayEnd, dayStart } from "@/lib/dates";
import { loadTallied, notEnteredRefs, sinceStart, type TalliedOrder } from "./orders";

export type ListParams = { q?: string; from?: string; to?: string; status?: string; tab?: string; page?: string };

export const LIST_TABS = [
  { key: "open", label: "Not entered", has: (r: TalliedOrder) => r.tally.state === "OPEN" },
  { key: "conflicts", label: "Conflicts", has: (r: TalliedOrder) => r.tally.conflicts.length > 0 && !r.tally.accepted },
  { key: "entered", label: "Entered", has: (r: TalliedOrder) => r.tally.state === "MATCH" || r.tally.state === "DIFF" },
  { key: "closed", label: "Not needed", has: (r: TalliedOrder) => r.tally.state === "CLOSED" },
  { key: "all", label: "All", has: () => true },
] as const;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const RECENT_DAYS = 90;

/** Every order the search and dates allow, before the tab is applied. */
export async function listOrders(sp: ListParams): Promise<TalliedOrder[]> {
  const and: Prisma.WebsiteOrderWhereInput[] = [await sinceStart()];
  const q = (sp.q ?? "").trim().slice(0, 60);
  if (q) {
    const has = { contains: q, mode: "insensitive" as const };
    const digits = q.replace(/\D/g, "").replace(/^92/, "0");
    and.push({ OR: [{ ref: has }, { customerName: has }, { city: has }, ...(digits.length >= 4 ? [{ customerPhone: { contains: digits } }] : [])] });
  }
  const from = DAY.test(sp.from ?? "") ? dayStart(sp.from!) : null;
  const to = DAY.test(sp.to ?? "") ? dayEnd(sp.to!) : null;
  if (from) and.push({ placedAt: { gte: from } });
  if (to) and.push({ placedAt: { lte: to } });
  if (sp.status) and.push({ status: sp.status });
  // With nothing asked for, old finished orders are left out; one still waiting never is.
  if (!q && !from && !to) {
    and.push({ OR: [{ placedAt: { gte: new Date(Date.now() - RECENT_DAYS * 86_400_000) } }, { ref: { in: await notEnteredRefs() } }] });
  }
  return loadTallied({ AND: and });
}
