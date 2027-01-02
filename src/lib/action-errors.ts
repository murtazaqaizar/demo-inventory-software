// Turning a thrown error into something the shopkeeper can act on.
//
// Without this, anything that throws inside a server action — a dropped
// database connection, a permission check, a timeout — reaches the browser as
// Next's generic error screen with a digest hash on it. That tells the person
// standing at the counter nothing, and it loses whatever they had typed.
//
// Every mutating action funnels through `safeAction`, so a failure comes back
// as an ordinary `{ ok: false, error }` result that the form already knows how
// to show inline, with the entered data still on screen.

import { ForbiddenError } from "@/lib/guards";
import { MissingMoneyAccountError } from "@/lib/money-accounts";

/**
 * Thrown inside a transaction to stop the save and roll it back, with the
 * sentence the person should read.
 */
export class SaveRefused extends Error {}

// Prisma's known error codes. Only the ones that can realistically happen here
// get their own wording; anything else falls through to the generic message.
const PRISMA_MESSAGES: Record<string, string> = {
  // Interactive transaction expired — almost always a slow connection.
  P2028: "That took too long to save and was cancelled — nothing was changed. Check your internet and try again.",
  // Unique constraint.
  P2002: "That already exists. Check for a duplicate entry.",
  // Foreign key constraint.
  P2003: "Something this refers to is missing or still in use. Refresh the page and try again.",
  // A number past what the database column holds (Rs 21,474,836.47, or 2,147,483 units).
  P2020: "An amount or quantity here is too large to save in one entry (the most is Rs 21,474,836, or 2,147,483 units). Split it into two entries.",
  // Two saves each waited for the other, and the database stopped one of them.
  P2034: "Two saves crossed, so this one was stopped. Nothing was saved. Press Save again.",
  // Record required but not found.
  P2025: "That record no longer exists — someone may have deleted it. Refresh the page.",
  // Can't reach the database.
  P1001: "Can't reach the database right now. Check your internet, then try again.",
  P1002: "The database took too long to respond. Try again in a moment.",
  P1008: "The database took too long to respond. Try again in a moment.",
  P1017: "The connection to the database dropped. Try again.",
};

// Postgres 40P01 (deadlock) reaches us under different Prisma codes, or none.
const isDeadlock = (e: unknown) => e instanceof Error && /40P01|deadlock detected/i.test(`${e.message} ${e.cause instanceof Error ? e.cause.message : ""}`);

function prismaCode(e: unknown): string | null {
  if (isDeadlock(e)) return "P2034";
  if (typeof e === "object" && e !== null && "code" in e) {
    const code = (e as { code: unknown }).code;
    // The same "number too large" (Postgres 22003) from one of our own SQL statements.
    if (code === "P2010" && e instanceof Error && e.message.includes("22003")) return "P2020";
    if (typeof code === "string" && /^P\d{4}$/.test(code)) return code;
  }
  return null;
}

export function describeActionError(e: unknown): string {
  if (e instanceof ForbiddenError) {
    return "You don't have permission to do that. Ask the owner.";
  }
  if (e instanceof MissingMoneyAccountError || e instanceof SaveRefused) return e.message;

  const code = prismaCode(e);
  if (code) {
    // Log the real thing for whoever is reading the server output; the person
    // at the counter gets the sentence above.
    console.error(`[action] Prisma ${code}`, e);
    return PRISMA_MESSAGES[code] ?? "The database rejected that change. Nothing was saved.";
  }

  console.error("[action] unhandled", e);
  return "Something went wrong and nothing was saved. Try again — if it keeps happening, note what you were doing and tell the developer.";
}

// Wrap an action body so a throw becomes a normal failed result instead of a
// crashed page. `onError` builds the failure in whatever shape the action
// returns, which differs slightly between modules.
export async function safeAction<T>(
  fn: () => Promise<T>,
  onError: (message: string) => T
): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    // A redirect (or notFound) is thrown on purpose by Next and must be
    // allowed to propagate, or navigation silently stops working.
    if (isNextControlFlow(e)) throw e;
    return onError(describeActionError(e));
  }
}

// Next signals redirect()/notFound() by throwing a tagged error. Swallowing
// those would turn a working navigation into a fake failure message.
function isNextControlFlow(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const digest = (e as { digest?: unknown }).digest;
  return typeof digest === "string" && (digest.startsWith("NEXT_REDIRECT") || digest === "NEXT_NOT_FOUND");
}
