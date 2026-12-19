"use server";

import bcrypt from "bcryptjs";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import {
  getMcpResourceUrl,
  getOriginFromHost,
  issueAuthCode,
  normalizeScopes,
  parseStrictResource,
} from "@/lib/mcp/oauth";

export type AuthorizeState = { error?: string };

async function expectedResourceFromHeaders(): Promise<string> {
  const h = await headers();
  return getMcpResourceUrl(getOriginFromHost(h.get("host")));
}

export async function handleAuthorize(
  _prev: AuthorizeState,
  formData: FormData
): Promise<AuthorizeState> {
  const decision = String(formData.get("decision") ?? "");
  const clientId = String(formData.get("client_id") ?? "");
  const redirectUri = String(formData.get("redirect_uri") ?? "");
  const codeChallenge = String(formData.get("code_challenge") ?? "");
  const state = String(formData.get("state") ?? "");
  const resource = String(formData.get("resource") ?? "") || null;
  const grantedScope = normalizeScopes(String(formData.get("granted_scope") ?? ""));

  const client = await prisma.oAuthClient.findUnique({ where: { clientId } });
  if (!client || !client.redirectUris.includes(redirectUri)) {
    return { error: "Invalid OAuth client or redirect URI." };
  }

  if (!codeChallenge || codeChallenge.length < 43 || codeChallenge.length > 128) {
    return { error: "Missing or invalid PKCE code_challenge." };
  }

  const expectedResource = await expectedResourceFromHeaders();
  const parsedRes = parseStrictResource(resource, expectedResource);
  if (!parsedRes.ok) {
    return { error: "Invalid OAuth resource parameter." };
  }

  if (decision === "deny") {
    const target = new URL(redirectUri);
    target.searchParams.set("error", "access_denied");
    if (state) target.searchParams.set("state", state);
    redirect(target.toString());
  }

  if (decision !== "allow") {
    return { error: "Invalid authorization decision." };
  }

  // Authenticate the approving user: use active NextAuth session if present,
  // otherwise validate inline username/password (also handles stale deactivated cookies).
  let user: { id: string; username: string; active: boolean; mcpEnabled: boolean } | null = null;
  const session = await auth();
  if (session?.user?.id) {
    const found = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { id: true, username: true, active: true, mcpEnabled: true },
    });
    if (found?.active) {
      user = found;
    }
  }

  if (!user) {
    const username = String(formData.get("username") ?? "").trim().toLowerCase();
    const password = String(formData.get("password") ?? "");
    if (!username || !password) {
      return { error: "Enter your username and password to approve this connection." };
    }
    const found = await prisma.user.findUnique({
      where: { username },
      select: { id: true, username: true, passwordHash: true, active: true, mcpEnabled: true },
    });
    if (!found) {
      return { error: "Invalid username or password." };
    }
    const ok = await bcrypt.compare(password, found.passwordHash);
    if (!ok) {
      return { error: "Invalid username or password." };
    }
    user = { id: found.id, username: found.username, active: found.active, mcpEnabled: found.mcpEnabled };
  }

  if (!user || !user.active) {
    return { error: "This login has been deactivated. Ask the shop owner." };
  }
  if (!user.mcpEnabled) {
    return { error: "AI / MCP access is turned off for this login. Ask the owner to enable it on the Users page." };
  }

  const code = await issueAuthCode({
    clientId: client.clientId,
    userId: user.id,
    redirectUri,
    codeChallenge,
    scope: grantedScope,
    resource: parsedRes.value ?? expectedResource,
  });

  await audit(
    { id: user.id, username: user.username },
    "MCP_AUTHORIZE",
    "OAuthClient",
    client.id,
    `Authorized AI client “${client.clientName}” (${grantedScope})`
  );

  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  if (state) target.searchParams.set("state", state);
  redirect(target.toString());
}
