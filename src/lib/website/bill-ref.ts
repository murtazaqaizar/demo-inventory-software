// The website order number typed on a bill, checked when the bill is saved.
import { prisma } from "@/lib/prisma";
import { can, type Access } from "@/lib/permissions";
import { cleanRef } from "./tally";
import { getConnection } from "./sync";
import type { Prisma } from "@/generated/prisma/client";

type Tx = Prisma.TransactionClient;

export type RefCheck = { ref: string | null } | { error: string } | { websiteWarning: string };

/**
 * Hold a website order's number until the transaction ends, so two people billing
 * or linking the same order take turns. Call it after the bill and products are
 * locked, then look again with `otherBillsWarning`. The order may not have arrived
 * yet, so there is no row to lock: the number itself is.
 */
export async function lockWebsiteRef(tx: Tx, ref: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"website-order:" + ref}))`;
}

/** The warning when `ref` already has a bill other than `exceptId`, or null. */
export async function otherBillsWarning(db: Tx, ref: string, exceptId?: string | null): Promise<string | null> {
  const others = await db.invoice.findMany({
    where: { websiteRef: ref, status: { not: "VOIDED" }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { number: true },
    orderBy: { number: "asc" },
  });
  return others.length
    ? `Website order ${ref} already has bill ${others.map((o) => `#${o.number}`).join(", ")}. Save only if this is the rest of the same order.`
    : null;
}

/**
 * `raw` undefined = the form didn't offer the field: keep what the bill has.
 * Two bills for one order, a cancelled order and a number we don't know are allowed,
 * but only once staff have seen the warning (`confirmed`).
 */
export async function checkWebsiteRef(raw: string | undefined, access: Access, current: { id: string; websiteRef: string | null } | null, confirmed: boolean): Promise<RefCheck> {
  const had = current?.websiteRef ?? null;
  if (raw === undefined) return { ref: had };
  const ref = cleanRef(raw);
  if (ref === null) return { error: "That is not a website order number. It looks like ABS-2026-1234." };
  if ((ref || null) === had) return { ref: had };
  if (!can(access, "onlineTally")) return { error: "You don't have permission to link bills to website orders. Ask the owner." };
  if (!ref || confirmed) return { ref: ref || null };

  const [others, order, connection] = await Promise.all([
    otherBillsWarning(prisma, ref, current?.id),
    prisma.websiteOrder.findUnique({ where: { ref }, select: { status: true } }),
    getConnection(),
  ]);
  if (others) return { websiteWarning: others };
  if (order?.status === "CANCELLED") return { websiteWarning: `Website order ${ref} is cancelled on the website.` };
  if (!order && connection?.enabled) return { websiteWarning: `There is no website order ${ref} in this software. Check the number. If the order is new, it links by itself when it arrives.` };
  return { ref };
}
