import { cache } from "react";
import { auth } from "@/auth";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { can, cleanPermissions, type Access, type Permission } from "@/lib/permissions";
import { getMcpActor } from "@/lib/mcp/context";
import { EXPIRED_ERROR, isExpired, passwordStamp } from "@/lib/login-guard";

// Role, active flag and page permissions are read from the database on every
// request, not from the login cookie. So when the owner unticks a page or
// switches a login off, it takes effect on that person's next click, with no
// need for them to sign out. One small query, shared by everything in the
// request through React's `cache`. The same query ends every browser signed in
// with a password that has since been changed ("stale").
const loadAccess = cache(async (userId: string, stamp: string): Promise<Access | "inactive" | "stale" | "expired"> => {
  const u = await prisma.user.findUnique({
    where: { id: userId },
    select: { role: true, active: true, permissions: true, passwordHash: true, expiresAt: true },
  });
  if (!u || !u.active) return "inactive";
  if (passwordStamp(u.passwordHash) !== stamp) return "stale";
  if (isExpired(u)) return "expired";
  return { role: u.role, permissions: cleanPermissions(u.permissions) };
});

// For SERVER COMPONENTS / pages: redirect to login or dashboard when not allowed.
//
// Wrapped in React's `cache` so the layout and the page it renders share one
// session decode instead of doing the work twice on every navigation.
export const requireUser = cache(async () => {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const access = await loadAccess(session.user.id, session.user.passwordStamp);
  if (typeof access === "string") redirect(`/login?error=${access}`);
  return { ...session.user, role: access.role, access };
});

export async function requireOwnerPage() {
  const user = await requireUser();
  if (user.role !== "OWNER") redirect("/"); // staff bounced from owner-only pages
  return user;
}

/** A page staff may open only when the owner has ticked it for them. */
export async function requirePage(key: Permission) {
  const user = await requireUser();
  if (!can(user.access, key)) redirect("/");
  return user;
}

export function isOwner(role: string | undefined) {
  return role === "OWNER";
}

// For API / ROUTE HANDLERS & server actions: throw a real 403, never just hide UI.
// The spec's permission promise is only meaningful if the server refuses.
export class ForbiddenError extends Error {
  status = 403;
  constructor(message = "Forbidden") {
    super(message);
  }
}

export async function requireUserApi() {
  const mcpActor = getMcpActor();
  if (mcpActor) {
    const u = await prisma.user.findUnique({
      where: { id: mcpActor.id },
      select: { role: true, active: true, permissions: true, mcpEnabled: true, expiresAt: true },
    });
    if (!u || !u.active || !u.mcpEnabled) {
      throw new ForbiddenError("This login or its AI access has been switched off");
    }
    if (isExpired(u)) throw new ForbiddenError(EXPIRED_ERROR);
    return {
      id: mcpActor.id,
      name: mcpActor.name,
      username: mcpActor.username,
      role: u.role,
      access: { role: u.role, permissions: cleanPermissions(u.permissions) },
    };
  }
  const session = await auth();
  if (!session?.user) throw new ForbiddenError("Not authenticated");
  const access = await loadAccess(session.user.id, session.user.passwordStamp);
  if (access === "inactive") throw new ForbiddenError("This login has been switched off");
  if (access === "stale") throw new ForbiddenError("The password was changed. Sign in again.");
  if (access === "expired") throw new ForbiddenError(EXPIRED_ERROR);
  return { ...session.user, role: access.role, access };
}

export async function requireOwnerApi() {
  const user = await requireUserApi();
  if (user.role !== "OWNER") throw new ForbiddenError("Owner access only");
  return user;
}

/** A server action or route allowed only when the owner has ticked `key`. */
export async function requirePermApi(key: Permission) {
  const user = await requireUserApi();
  if (!can(user.access, key)) throw new ForbiddenError("You don't have access to this. Ask the owner.");
  return user;
}

// Wrap a route handler so ForbiddenError becomes a 403 JSON response.
export function withOwner(
  handler: () => Promise<Response> | Response
): () => Promise<Response> {
  return withGuard(requireOwnerApi, handler);
}

export function withPermission(
  key: Permission,
  handler: () => Promise<Response> | Response
): () => Promise<Response> {
  return withGuard(() => requirePermApi(key), handler);
}

function withGuard(
  guard: () => Promise<unknown>,
  handler: () => Promise<Response> | Response
): () => Promise<Response> {
  return async () => {
    try {
      await guard();
      return await handler();
    } catch (e) {
      if (e instanceof ForbiddenError) {
        return Response.json({ error: e.message }, { status: 403 });
      }
      throw e;
    }
  };
}
