// Checking a password, in one place for both sign-in pages (the app's own and the
// AI connection's), so neither is a way around the limit on wrong tries.
//
// Every try is written to the activity log BEFORE the password is checked, then
// counted. Counting first would let a burst of simultaneous guesses all see "none
// so far". The log doubles as the counter, so the limit holds across server
// instances and the owner can see who has been trying.

import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";

export const MAX_WRONG_TRIES = 5;
export const PAUSE_MINUTES = 15;
export const MIN_PASSWORD_LENGTH = 8;

/** Shown for a wrong password AND a paused login: telling them apart would confirm the username exists. */
export const SIGN_IN_ERROR = `Invalid username or password. After ${MAX_WRONG_TRIES} wrong tries a login is paused for ${PAUSE_MINUTES} minutes.`;

/**
 * Changes whenever the password does. A signed-in browser carries the stamp it
 * signed in with; once they differ, that browser has to sign in again. It is a
 * one-way hash of an already salted hash, so it gives nothing away.
 */
export const passwordStamp = (passwordHash: string) =>
  createHash("sha256").update(passwordHash).digest("base64url").slice(0, 22);

/** True once a demo login's end time has passed. Logins without one never end. */
export const isExpired = (user: { expiresAt: Date | null }) =>
  user.expiresAt !== null && user.expiresAt.getTime() <= Date.now();

export const EXPIRED_ERROR = "This demo login has ended. Contact us if you need more time.";

/** The user when the password is right and the login is not paused, else null. */
export async function checkPassword(rawUsername: string, password: string) {
  const user = await prisma.user.findUnique({ where: { username: rawUsername.trim().toLowerCase() } });
  if (!user) return null;

  const attempt = await prisma.auditLog.create({
    data: {
      userId: user.id,
      username: user.username,
      action: "LOGIN_FAILED",
      entity: "Login",
      entityId: user.id,
      summary: `Wrong password for ${user.username}`,
    },
  });

  // A good sign-in, or the owner setting a new password, starts the count again.
  const reset = await prisma.auditLog.findFirst({
    where: { entityId: user.id, action: { in: ["LOGIN", "PASSWORD_CHANGE"] } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const windowStart = new Date(Date.now() - PAUSE_MINUTES * 60_000);
  const since = reset && reset.createdAt > windowStart ? reset.createdAt : windowStart;
  const tries = await prisma.auditLog.count({
    where: { entityId: user.id, action: "LOGIN_FAILED", createdAt: { gt: since } },
  });
  if (tries > MAX_WRONG_TRIES) {
    // Not checked, so not a try: keeping it would let someone extend the pause
    // for ever and fill the log.
    await prisma.auditLog.deleteMany({ where: { id: attempt.id } });
    return null;
  }

  if (!(await bcrypt.compare(password, user.passwordHash))) return null;

  await prisma.auditLog.update({
    where: { id: attempt.id },
    data: { action: "LOGIN", summary: !user.active
        ? `${user.username} tried to sign in, but the login is switched off`
        : isExpired(user)
        ? `${user.username} tried to sign in after the login ended`
        : `${user.username} signed in`, createdAt: new Date() },
  });
  return user;
}
