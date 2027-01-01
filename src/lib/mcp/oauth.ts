import crypto from "node:crypto";
import { isExpired } from "@/lib/login-guard";
import { prisma } from "@/lib/prisma";
import { cleanPermissions, type Access } from "@/lib/permissions";
import type { Role } from "@/generated/prisma/enums";

export const MCP_SCOPE_READ = "mcp:read";
export const MCP_SCOPE_WRITE = "mcp:write";
export const MCP_SCOPES_SUPPORTED = [MCP_SCOPE_READ, MCP_SCOPE_WRITE] as const;
export const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const ACCESS_TOKEN_TTL_SEC = 60 * 60; // 1 hour
export const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
export const MAX_OAUTH_CLIENTS = 500;

export function normalizeScopes(raw?: string | null): string {
  if (!raw || !raw.trim()) return MCP_SCOPE_READ;
  const parts = new Set(raw.trim().split(/\s+/));
  const granted: string[] = [];
  if (parts.has(MCP_SCOPE_READ) || parts.has(MCP_SCOPE_WRITE)) granted.push(MCP_SCOPE_READ);
  if (parts.has(MCP_SCOPE_WRITE)) granted.push(MCP_SCOPE_WRITE);
  return granted.length ? granted.join(" ") : MCP_SCOPE_READ;
}

export function hasScope(actor: McpActor, required: string): boolean {
  return actor.scope.split(/\s+/).includes(required);
}

export type McpActor = {
  id: string;
  name: string;
  username: string;
  role: Role;
  access: Access;
  scope: string;
  tokenId: string;
};

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

/** RFC 7636 PKCE S256 check using constant-time comparison. */
export function verifyPkceS256(verifier: string, expectedChallenge: string): boolean {
  if (!verifier || verifier.length < 43 || verifier.length > 128) return false;
  if (!/^[A-Za-z0-9\-._~]+$/.test(verifier)) return false;
  const computed = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
  const a = Buffer.from(computed, "utf8");
  const b = Buffer.from(expectedChallenge, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Derive the canonical public origin for this app WITHOUT trusting client-supplied
 * X-Forwarded-Host / X-Forwarded-Proto headers (prevents host/audience spoofing).
 *
 * Precedence:
 *   1. Explicit server env: MCP_PUBLIC_ORIGIN / AUTH_URL / NEXTAUTH_URL
 *   2. Vercel production domain env: VERCEL_PROJECT_PRODUCTION_URL
 *   3. Request URL origin (local dev / direct server host)
 */
export function getOriginFromHost(hostHeader?: string | null, fallbackUrl?: string): string {
  const configured =
    process.env.MCP_PUBLIC_ORIGIN?.trim() ||
    process.env.AUTH_URL?.trim() ||
    process.env.NEXTAUTH_URL?.trim();
  if (configured) {
    try {
      const u = new URL(configured);
      if (u.protocol === "https:" || u.protocol === "http:") {
        return u.origin;
      }
    } catch {
      // fall through
    }
  }
  const vercelHost = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (vercelHost && /^[a-zA-Z0-9.\-:]+$/.test(vercelHost)) {
    return `https://${vercelHost}`;
  }
  const trimmedHost = hostHeader?.trim();
  const fallbackHost = fallbackUrl ? new URL(fallbackUrl).host : "127.0.0.1:3000";
  const host = trimmedHost && /^[a-zA-Z0-9.\-:\[\]]+$/.test(trimmedHost) ? trimmedHost : fallbackHost;
  const hostname = host.replace(/^\[([^\]]+)\](:\d+)?$/, "$1").split(":")[0].toLowerCase();
  const isLoopback = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  return `${isLoopback ? "http" : "https"}://${host}`;
}

export function getRequestOrigin(req?: Request): string {
  if (!req) return getOriginFromHost();
  return getOriginFromHost(req.headers.get("host"), req.url);
}

export function getMcpResourceUrl(origin: string): string {
  return `${origin}/api/mcp`;
}

/**
 * OAuth 2.1 redirect URI validation:
 * - HTTPS allowed for any host
 * - HTTP allowed ONLY for loopback (localhost / 127.0.0.1 / [::1])
 * - Fragments (#...) and embedded userinfo (user:pass@) are forbidden.
 */
export function isValidRedirectUri(raw: string): boolean {
  if (raw.includes("#")) return false;
  try {
    const u = new URL(raw);
    if (u.hash || u.username || u.password) return false;
    if (u.protocol === "https:") return Boolean(u.hostname);
    if (u.protocol === "http:") {
      return u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Strict RFC 8707 resource indicator validation.
 * Empty/omitted -> valid null.
 * Non-empty -> must be an http(s) URL with no fragment, userinfo, or query,
 * and if `expectedResource` is given, must match it exactly after stripping trailing slash.
 */
export function parseStrictResource(
  raw: string | null | undefined,
  expectedResource?: string
): { ok: true; value: string | null } | { ok: false } {
  if (raw === undefined || raw === null || raw.trim() === "") {
    return { ok: true, value: null };
  }
  const trimmed = raw.trim();
  if (trimmed.includes("#")) return { ok: false };
  try {
    const u = new URL(trimmed);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.hash || u.username || u.password || u.search) {
      return { ok: false };
    }
    const normalized = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
    if (expectedResource) {
      const exp = expectedResource.replace(/\/+$/, "");
      if (normalized !== exp) return { ok: false };
    }
    return { ok: true, value: normalized };
  } catch {
    return { ok: false };
  }
}

export async function registerOAuthClient(input: {
  clientName: string;
  redirectUris: string[];
}): Promise<{ ok: true; client: Awaited<ReturnType<typeof prisma.oAuthClient.create>> } | { ok: false; error: string }> {
  // Bound table growth without 30-day lockout: when at cap, evict oldest unused
  // clients (no active tokens and no unexpired unused auth codes) FIFO.
  const count = await prisma.oAuthClient.count();
  if (count >= MAX_OAUTH_CLIENTS) {
    const now = new Date();
    const [activeTokClients, activeCodeClients] = await Promise.all([
      prisma.oAuthToken.findMany({
        where: { revokedAt: null, refreshExpiresAt: { gt: now } },
        select: { clientId: true },
        distinct: ["clientId"],
      }),
      prisma.oAuthAuthCode.findMany({
        where: { usedAt: null, expiresAt: { gt: now } },
        select: { clientId: true },
        distinct: ["clientId"],
      }),
    ]);
    const protectedIds = [...new Set([...activeTokClients.map((r) => r.clientId), ...activeCodeClients.map((r) => r.clientId)])];
    const toEvict = await prisma.oAuthClient.findMany({
      where: protectedIds.length ? { clientId: { notIn: protectedIds } } : {},
      orderBy: { createdAt: "asc" },
      take: Math.max(10, count - MAX_OAUTH_CLIENTS + 10),
      select: { id: true },
    });
    if (toEvict.length > 0) {
      await prisma.oAuthClient.deleteMany({ where: { id: { in: toEvict.map((r) => r.id) } } });
    }
    const afterEvict = await prisma.oAuthClient.count();
    if (afterEvict >= MAX_OAUTH_CLIENTS) {
      return { ok: false, error: "Maximum number of active OAuth clients reached." };
    }
  }

  const clientId = `mcp_${randomToken(18)}`;
  const client = await prisma.oAuthClient.create({
    data: {
      clientId,
      clientName: input.clientName.trim().slice(0, 100),
      redirectUris: input.redirectUris,
      tokenEndpointAuthMethod: "none",
    },
  });
  return { ok: true, client };
}

export async function issueAuthCode(input: {
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  scope?: string;
  resource?: string | null;
}): Promise<string> {
  const parsedRes = parseStrictResource(input.resource);
  const code = randomToken(32);
  await prisma.oAuthAuthCode.create({
    data: {
      codeHash: sha256Hex(code),
      clientId: input.clientId,
      userId: input.userId,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: "S256",
      scope: normalizeScopes(input.scope),
      resource: parsedRes.ok ? parsedRes.value : null,
      expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS),
    },
  });
  return code;
}

export type TokenExchangeResult =
  | {
      ok: true;
      access_token: string;
      token_type: "Bearer";
      expires_in: number;
      refresh_token: string;
      scope: string;
    }
  | { ok: false; error: string; error_description: string; status?: number };

export async function exchangeAuthCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  resource?: string | null;
  expectedResource: string;
}): Promise<TokenExchangeResult> {
  const codeHash = sha256Hex(input.code);
  const now = new Date();

  const reqResource = parseStrictResource(input.resource, input.expectedResource);
  if (!reqResource.ok) {
    return { ok: false, error: "invalid_target", error_description: "Resource indicator is invalid or does not match this server." };
  }

  const row = await prisma.oAuthAuthCode.findUnique({
    where: { codeHash },
    include: {
      user: { select: { id: true, active: true, mcpEnabled: true, expiresAt: true } },
    },
  });

  if (!row) {
    return { ok: false, error: "invalid_grant", error_description: "Authorization code is invalid." };
  }
  if (row.usedAt) {
    // OAuth 2.1 §4.1.2: auth code replay MUST revoke tokens previously issued from this code.
    await prisma.oAuthToken.updateMany({
      where: { authCodeId: row.id, revokedAt: null },
      data: { revokedAt: now },
    });
    return { ok: false, error: "invalid_grant", error_description: "Authorization code has already been used." };
  }
  if (row.expiresAt <= now) {
    return { ok: false, error: "invalid_grant", error_description: "Authorization code has expired." };
  }
  if (row.clientId !== input.clientId || row.redirectUri !== input.redirectUri) {
    return { ok: false, error: "invalid_grant", error_description: "Client or redirect URI mismatch." };
  }
  if (!verifyPkceS256(input.codeVerifier, row.codeChallenge)) {
    return { ok: false, error: "invalid_grant", error_description: "PKCE code_verifier check failed." };
  }

  if (row.resource && reqResource.value && row.resource !== reqResource.value) {
    return { ok: false, error: "invalid_target", error_description: "Resource indicator mismatch." };
  }
  if (row.resource && row.resource !== input.expectedResource.replace(/\/+$/, "")) {
    return { ok: false, error: "invalid_target", error_description: "Authorization code resource does not match this server." };
  }

  if (!row.user.active || !row.user.mcpEnabled || isExpired(row.user)) {
    return { ok: false, error: "invalid_grant", error_description: "MCP access is disabled for this login." };
  }

  // Single-use atomic claim: prevents concurrent replay of the same authorization code.
  const claimed = await prisma.oAuthAuthCode.updateMany({
    where: { id: row.id, usedAt: null },
    data: { usedAt: now },
  });
  if (claimed.count !== 1) {
    await prisma.oAuthToken.updateMany({
      where: { authCodeId: row.id, revokedAt: null },
      data: { revokedAt: now },
    });
    return { ok: false, error: "invalid_grant", error_description: "Authorization code has already been used." };
  }

  const client = await prisma.oAuthClient.findUnique({
    where: { clientId: row.clientId },
    select: { clientName: true },
  });

  const accessToken = `mcp_at_${randomToken(32)}`;
  const refreshToken = `mcp_rt_${randomToken(32)}`;
  const familyId = `fam_${randomToken(16)}`;

  await prisma.oAuthToken.create({
    data: {
      familyId,
      authCodeId: row.id,
      accessTokenHash: sha256Hex(accessToken),
      refreshTokenHash: sha256Hex(refreshToken),
      clientId: row.clientId,
      clientName: client?.clientName ?? "MCP Client",
      userId: row.userId,
      scope: row.scope,
      resource: row.resource ?? reqResource.value ?? input.expectedResource.replace(/\/+$/, ""),
      expiresAt: new Date(now.getTime() + ACCESS_TOKEN_TTL_SEC * 1000),
      refreshExpiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_SEC * 1000),
    },
  });

  return {
    ok: true,
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SEC,
    refresh_token: refreshToken,
    scope: row.scope,
  };
}

export async function refreshAccessToken(input: {
  refreshToken: string;
  clientId: string;
  resource?: string | null;
  expectedResource: string;
}): Promise<TokenExchangeResult> {
  const refreshHash = sha256Hex(input.refreshToken);
  const now = new Date();

  const reqResource = parseStrictResource(input.resource, input.expectedResource);
  if (!reqResource.ok) {
    return { ok: false, error: "invalid_target", error_description: "Resource indicator is invalid or does not match this server." };
  }

  const existing = await prisma.oAuthToken.findUnique({
    where: { refreshTokenHash: refreshHash },
    include: {
      user: { select: { id: true, active: true, mcpEnabled: true, expiresAt: true } },
    },
  });

  if (!existing) {
    return { ok: false, error: "invalid_grant", error_description: "Refresh token is invalid." };
  }

  // OAuth 2.1 §4.3.1: public clients MUST bind refresh tokens to client_id.
  if (existing.clientId !== input.clientId) {
    return { ok: false, error: "invalid_grant", error_description: "Client mismatch." };
  }

  if (existing.revokedAt) {
    // OAuth 2.1 §4.3.1: reuse of an already-rotated/revoked refresh token revokes the entire token family.
    await prisma.oAuthToken.updateMany({
      where: { familyId: existing.familyId, revokedAt: null },
      data: { revokedAt: now },
    });
    return { ok: false, error: "invalid_grant", error_description: "Refresh token has been revoked." };
  }

  if (existing.refreshExpiresAt <= now) {
    return { ok: false, error: "invalid_grant", error_description: "Refresh token has expired." };
  }

  if (existing.resource && reqResource.value && existing.resource !== reqResource.value) {
    return { ok: false, error: "invalid_target", error_description: "Resource indicator mismatch." };
  }
  if (existing.resource && existing.resource !== input.expectedResource.replace(/\/+$/, "")) {
    return { ok: false, error: "invalid_target", error_description: "Token resource does not match this server." };
  }

  if (!existing.user.active || !existing.user.mcpEnabled || isExpired(existing.user)) {
    return { ok: false, error: "invalid_grant", error_description: "MCP access is disabled for this login." };
  }

  // Atomic rotation: revoke existing token only if still unrevoked.
  const revoked = await prisma.oAuthToken.updateMany({
    where: { id: existing.id, revokedAt: null },
    data: { revokedAt: now },
  });
  if (revoked.count !== 1) {
    await prisma.oAuthToken.updateMany({
      where: { familyId: existing.familyId, revokedAt: null },
      data: { revokedAt: now },
    });
    return { ok: false, error: "invalid_grant", error_description: "Refresh token was already used or revoked." };
  }

  const accessToken = `mcp_at_${randomToken(32)}`;
  const nextRefreshToken = `mcp_rt_${randomToken(32)}`;

  await prisma.oAuthToken.create({
    data: {
      familyId: existing.familyId,
      authCodeId: existing.authCodeId,
      accessTokenHash: sha256Hex(accessToken),
      refreshTokenHash: sha256Hex(nextRefreshToken),
      clientId: existing.clientId,
      clientName: existing.clientName,
      userId: existing.userId,
      scope: existing.scope,
      resource: existing.resource ?? reqResource.value ?? input.expectedResource.replace(/\/+$/, ""),
      expiresAt: new Date(now.getTime() + ACCESS_TOKEN_TTL_SEC * 1000),
      refreshExpiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_SEC * 1000),
    },
  });

  return {
    ok: true,
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SEC,
    refresh_token: nextRefreshToken,
    scope: existing.scope,
  };
}

/**
 * Pure read-only Bearer token verification for `/api/mcp`.
 * Reads User.active, User.role, User.permissions and User.mcpEnabled live from
 * Postgres on every call, and writes nothing to the database.
 */
export async function authenticateMcpRequest(req: Request): Promise<McpActor | null> {
  const authHeader = req.headers.get("authorization");
  if (!authHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) return null;
  const rawToken = match[1];
  if (!rawToken || rawToken.length < 20 || rawToken.length > 512) return null;

  const accessTokenHash = sha256Hex(rawToken);
  const now = new Date();

  const row = await prisma.oAuthToken.findUnique({
    where: { accessTokenHash },
    select: {
      id: true,
      scope: true,
      resource: true,
      expiresAt: true,
      revokedAt: true,
      user: {
        select: {
          id: true,
          name: true,
          username: true,
          role: true,
          active: true,
          permissions: true,
          mcpEnabled: true,
          expiresAt: true,
        },
      },
    },
  });

  if (!row || row.revokedAt || row.expiresAt <= now) return null;
  if (!row.user.active || !row.user.mcpEnabled || isExpired(row.user)) return null;

  if (row.resource) {
    const expected = getMcpResourceUrl(getRequestOrigin(req)).replace(/\/+$/, "");
    if (row.resource !== expected) return null;
  }

  return {
    id: row.user.id,
    name: row.user.name,
    username: row.user.username,
    role: row.user.role,
    access: {
      role: row.user.role,
      permissions: cleanPermissions(row.user.permissions),
    },
    scope: row.scope,
    tokenId: row.id,
  };
}

/**
 * RFC 6750 §3.1: When the request lacks any authentication info, omit `error="invalid_token"`
 * so initial OAuth discovery probes receive a clean challenge pointing at resource_metadata.
 */
export function unauthorizedMcpResponse(
  origin: string,
  hasAuthHeader: boolean,
  description = "Valid OAuth 2.1 Bearer token required."
): Response {
  const metaUrl = `${origin}/.well-known/oauth-protected-resource`;
  const challenge = hasAuthHeader
    ? `Bearer realm="mcp", resource_metadata="${metaUrl}", error="invalid_token"`
    : `Bearer realm="mcp", resource_metadata="${metaUrl}"`;
  return new Response(
    JSON.stringify({
      error: "unauthorized",
      error_description: description,
    }),
    {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "WWW-Authenticate": challenge,
      },
    }
  );
}
