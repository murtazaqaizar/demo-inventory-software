"use server";

import { z } from "zod";
import bcrypt from "bcryptjs";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { SaveRefused, safeAction } from "@/lib/action-errors";
import { TX_OPTIONS } from "@/lib/tx";
import { requireOwnerApi } from "@/lib/guards";
import { audit } from "@/lib/audit";
import { dateTimeLabel, dayEnd } from "@/lib/dates";
import { MIN_PASSWORD_LENGTH } from "@/lib/login-guard";
import { DEFAULT_STAFF_PERMISSIONS, DEMO_PERMISSIONS, PERMISSIONS, cleanPermissions } from "@/lib/permissions";

export type ActionResult = { ok: boolean; error?: string; message?: string };

const pwSchema = z.object({
  userId: z.string().min(1),
  newPassword: z.string().min(MIN_PASSWORD_LENGTH, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`),
  confirm: z.string(),
});

export async function changePassword(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const actor = await requireOwnerApi();
    const parsed = pwSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const { userId, newPassword, confirm } = parsed.data;
    if (newPassword !== confirm) return { ok: false, error: "Passwords do not match" };

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return { ok: false, error: "User not found" };

    const now = new Date();
    await prisma.user.update({
      where: { id: userId },
      data: { passwordHash: await bcrypt.hash(newPassword, 10) },
    });
    await Promise.all([
      prisma.oAuthToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } }),
      prisma.oAuthAuthCode.updateMany({ where: { userId, usedAt: null }, data: { usedAt: now } }),
    ]);

    await audit({ id: actor.id, username: actor.username }, "PASSWORD_CHANGE", "User", userId, `Changed password for ${user.username}`);
    revalidatePath("/users");
    return { ok: true, message: `Password updated for ${user.username}` };
}, (error) => ({ ok: false, error }));
}

// --- Improvement 10: add more staff logins --------------------------------
const createSchema = z.object({
  name: z.string().min(1, "Name is required"),
  username: z
    .string()
    .min(3, "Username must be at least 3 characters")
    .regex(/^[a-zA-Z0-9._-]+$/, "Letters, numbers, dot, dash and underscore only"),
  password: z.string().min(MIN_PASSWORD_LENGTH, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`),
  role: z.enum(["OWNER", "STAFF"]).default("STAFF"),
});

export async function createUser(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const actor = await requireOwnerApi();
    const parsed = createSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const d = parsed.data;

    const existing = await prisma.user.findUnique({ where: { username: d.username.toLowerCase() } });
    if (existing) return { ok: false, error: "That username is already taken" };

    const user = await prisma.user.create({
      data: {
        name: d.name,
        username: d.username.toLowerCase(),
        passwordHash: await bcrypt.hash(d.password, 10),
        role: d.role,
        // A new staff login starts with what staff could always open; the owner
        // can change it straight away on this page.
        permissions: d.role === "STAFF" ? DEFAULT_STAFF_PERMISSIONS : [],
        mcpEnabled: d.role === "OWNER",
      },
    });

    await audit({ id: actor.id, username: actor.username }, "USER_CREATE", "User", user.id, `Created ${d.role} login “${user.username}”`);
    revalidatePath("/users");
    return { ok: true, message: `Login “${user.username}” created` };
}, (error) => ({ ok: false, error }));
}

// --- Demo logins: a staff login for one client that ends by itself ---------
const HOUR_MS = 3_600_000;
const DEMO_HOURS: Record<string, number> = { "24h": 24, "48h": 48, "7d": 7 * 24 };

const demoSchema = z.object({
  clientName: z.string().trim().min(1, "Type the client's name").max(60, "Keep the client's name under 60 characters"),
  password: z.string().min(MIN_PASSWORD_LENGTH, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`),
  validFor: z.enum(["24h", "48h", "7d", "date"]),
  untilDate: z.string().optional(),
});

export type DemoLoginResult = ActionResult & { login?: { username: string; until: string } };

export async function createDemoLogin(formData: FormData): Promise<DemoLoginResult> {
  return safeAction<DemoLoginResult>(async () => {
    const actor = await requireOwnerApi();
    const parsed = demoSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message };
    const d = parsed.data;

    let expiresAt: Date;
    if (d.validFor === "date") {
      expiresAt = dayEnd(d.untilDate ?? ""); // the whole of that day counts
      if (Number.isNaN(expiresAt.getTime())) return { ok: false, error: "Pick the last day" };
      if (expiresAt.getTime() <= Date.now()) return { ok: false, error: "The last day can't be in the past" };
    } else {
      expiresAt = new Date(Date.now() + DEMO_HOURS[d.validFor] * HOUR_MS);
    }

    // "Ali Traders" → ali-traders, then ali-traders-2 … A name with no English
    // letters or digits becomes "client".
    const slug = d.clientName.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 30).replace(/^-+|-+$/g, "");
    const base = slug.length >= 3 ? slug : slug ? `client-${slug}` : "client";
    const taken = new Set(
      (await prisma.user.findMany({ where: { username: { startsWith: base } }, select: { username: true } })).map((u) => u.username)
    );
    let username = base;
    for (let n = 2; taken.has(username); n++) username = `${base}-${n}`;

    const user = await prisma.user.create({
      data: {
        name: d.clientName,
        username,
        passwordHash: await bcrypt.hash(d.password, 10),
        role: "STAFF",
        permissions: DEMO_PERMISSIONS,
        mcpEnabled: false,
        expiresAt,
      },
    });

    const until = dateTimeLabel(expiresAt);
    await audit({ id: actor.id, username: actor.username }, "USER_CREATE", "User", user.id, `Created demo login “${username}”, ends ${until}`);
    revalidatePath("/users");
    return { ok: true, login: { username, until } };
  }, (error) => ({ ok: false, error }));
}

const toggleSchema = z.object({ userId: z.string().min(1) });

// Deactivate rather than delete, so the activity history stays meaningful.
export async function toggleUserActive(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const actor = await requireOwnerApi();
    const parsed = toggleSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: "Invalid input" };

    if (parsed.data.userId === actor.id) return { ok: false, error: "You cannot deactivate your own login" };

    const user = await prisma.$transaction(async (tx) => {
      // Every owner is held, so two owners switching each other off take turns and the
      // second one is stopped. Always in id order, or each could wait for the other.
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "role" = 'OWNER' OR "id" = ${parsed.data.userId} ORDER BY "id" FOR NO KEY UPDATE`;
      const user = await tx.user.findUnique({ where: { id: parsed.data.userId } });
      if (!user) throw new SaveRefused("User not found");
      const me = await tx.user.findUnique({ where: { id: actor.id }, select: { active: true } });
      if (!me?.active) throw new SaveRefused("Your own login has just been switched off.");

      if (user.active && user.role === "OWNER") {
        const owners = await tx.user.count({ where: { role: "OWNER", active: true } });
        if (owners <= 1) throw new SaveRefused("There must be at least one active owner");
      }

      await tx.user.update({ where: { id: user.id }, data: { active: !user.active } });
      if (user.active) {
        const now = new Date();
        await tx.oAuthToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now } });
        await tx.oAuthAuthCode.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: now } });
      }
      return user;
    }, TX_OPTIONS);
    await audit(
      { id: actor.id, username: actor.username },
      user.active ? "USER_DEACTIVATE" : "USER_ACTIVATE",
      "User",
      user.id,
      `${user.active ? "Deactivated" : "Reactivated"} login “${user.username}”`
    );
    revalidatePath("/users");
    return { ok: true, message: `${user.username} ${user.active ? "deactivated" : "reactivated"}` };
}, (error) => ({ ok: false, error }));
}

/** 24 hours more: from the end time, or from now when it has already passed. */
export async function extendDemoLogin(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const actor = await requireOwnerApi();
    const parsed = toggleSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: "Invalid input" };

    const user = await prisma.user.findUnique({ where: { id: parsed.data.userId } });
    if (!user) return { ok: false, error: "User not found" };
    if (!user.expiresAt) return { ok: false, error: "This login has no end time" };

    const expiresAt = new Date(Math.max(user.expiresAt.getTime(), Date.now()) + 24 * HOUR_MS);
    await prisma.user.update({ where: { id: user.id }, data: { expiresAt } });
    const until = dateTimeLabel(expiresAt);
    await audit({ id: actor.id, username: actor.username }, "USER_EXTEND", "User", user.id, `Demo login “${user.username}” now ends ${until}`);
    revalidatePath("/users");
    return { ok: true, message: `Now ends ${until}` };
  }, (error) => ({ ok: false, error }));
}

// --- Staff permissions (client request 2026-12-05) -------------------------
// The owner ticks which pages a staff login may open. The form sends one
// "perm" field per ticked box. Takes effect on that person's next click,
// because every page reads permissions from the database (lib/guards).
export async function setPermissions(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const actor = await requireOwnerApi();
    const userId = String(formData.get("userId") ?? "");
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return { ok: false, error: "User not found" };
    if (user.role === "OWNER") return { ok: false, error: "An owner can always open every page." };

    const before = cleanPermissions(user.permissions);
    const after = cleanPermissions(formData.getAll("perm").map(String));
    await prisma.user.update({ where: { id: user.id }, data: { permissions: after } });

    const label = (k: string) => PERMISSIONS.find((p) => p.key === k)?.label ?? k;
    const added = after.filter((k) => !before.includes(k)).map(label);
    const removed = before.filter((k) => !after.includes(k)).map(label);
    const change = [
      added.length ? `allowed ${added.join(", ")}` : "",
      removed.length ? `removed ${removed.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("; ");
    await audit(
      { id: actor.id, username: actor.username },
      "USER_PERMISSIONS",
      "User",
      user.id,
      `Permissions for “${user.username}”: ${change || "no change"}`
    );
    revalidatePath("/users");
    return { ok: true, message: change ? `Saved for ${user.username}` : "No change" };
  }, (error) => ({ ok: false, error }));
}

export async function toggleUserMcp(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const actor = await requireOwnerApi();
    const parsed = toggleSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: "Invalid input" };

    const user = await prisma.user.findUnique({ where: { id: parsed.data.userId } });
    if (!user) return { ok: false, error: "User not found" };

    const next = !user.mcpEnabled;
    await prisma.user.update({ where: { id: user.id }, data: { mcpEnabled: next } });
    if (!next) {
      const now = new Date();
      await Promise.all([
        prisma.oAuthToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now } }),
        prisma.oAuthAuthCode.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: now } }),
      ]);
    }
    await audit(
      { id: actor.id, username: actor.username },
      "USER_MCP_TOGGLE",
      "User",
      user.id,
      `${next ? "Enabled" : "Disabled"} AI (MCP) access for “${user.username}”`
    );
    revalidatePath("/users");
    return { ok: true, message: `AI (MCP) ${next ? "enabled" : "disabled"} for ${user.username}` };
  }, (error) => ({ ok: false, error }));
}

const revokeSchema = z.object({ tokenId: z.string().min(1) });

export async function revokeMcpToken(formData: FormData): Promise<ActionResult> {
  return safeAction(async () => {
    const actor = await requireOwnerApi();
    const parsed = revokeSchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) return { ok: false, error: "Invalid token ID" };

    const token = await prisma.oAuthToken.findUnique({
      where: { id: parsed.data.tokenId },
      include: { user: { select: { username: true } } },
    });
    if (!token) return { ok: false, error: "Session not found" };

    // Revoke the entire rotation family so a token rotated between page render and click cannot stay active.
    const res = await prisma.oAuthToken.updateMany({
      where: { familyId: token.familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (res.count > 0) {
      await audit(
        { id: actor.id, username: actor.username },
        "MCP_TOKEN_REVOKE",
        "OAuthToken",
        token.id,
        `Revoked AI session “${token.clientName}” for ${token.user.username}`
      );
    }
    revalidatePath("/users");
    return { ok: true, message: `Revoked ${token.clientName}` };
  }, (error) => ({ ok: false, error }));
}
