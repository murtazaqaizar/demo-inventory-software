// Closed books (accounting P3). Once the owner closes the books through a day,
// nothing may be dated on or before it, and nothing dated then may be edited or
// voided — corrections go into the open period as new documents (a return, a
// reversing payment), so figures that were already counted never change.

import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

export async function booksClosedThrough(db: Db = prisma): Promise<Date | null> {
  const s = await db.businessSettings.findUnique({ where: { id: "default" }, select: { booksClosedThrough: true } });
  return s?.booksClosedThrough ?? null;
}

const day = (d: Date) => d.toLocaleDateString("en-PK", { day: "numeric", month: "short", year: "numeric" });

/** Why `date` may not be written to, or null when its period is open. */
export async function closedPeriodError(date: Date, what: string, db: Db = prisma): Promise<string | null> {
  const through = await booksClosedThrough(db);
  if (!through || date.getTime() > through.getTime()) return null;
  return `The books are closed up to ${day(through)}. ${what} dated ${day(date)} can't be saved or changed. Record the correction with today's date instead (for example a return, or a new bill).`;
}
