import { headers } from "next/headers";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { isExpired, passwordStamp } from "@/lib/login-guard";
import { getBusinessSettings } from "@/lib/settings";
import { getMcpResourceUrl, getOriginFromHost, MCP_SCOPE_WRITE, normalizeScopes, parseStrictResource } from "@/lib/mcp/oauth";
import { AuthorizeForm } from "./authorize-form";

export const dynamic = "force-dynamic";

async function canonicalOriginFromHeaders(): Promise<string> {
  const h = await headers();
  return getOriginFromHost(h.get("host"));
}

export default async function OAuthAuthorizePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const duplicateParam = Object.entries(sp).find(([, v]) => Array.isArray(v))?.[0] ?? null;
  const pick = (k: string) => {
    const v = sp[k];
    return typeof v === "string" ? v : "";
  };

  const responseType = pick("response_type");
  const clientId = pick("client_id");
  const redirectUri = pick("redirect_uri");
  const codeChallenge = pick("code_challenge");
  const codeChallengeMethod = pick("code_challenge_method");
  const state = pick("state");
  const resource = pick("resource");
  const requestedScope = normalizeScopes(pick("scope"));
  const requestsWrite = requestedScope.split(/\s+/).includes(MCP_SCOPE_WRITE);

  const [settings, client, session, origin] = await Promise.all([
    getBusinessSettings(),
    clientId ? prisma.oAuthClient.findUnique({ where: { clientId } }) : Promise.resolve(null),
    auth(),
    canonicalOriginFromHeaders(),
  ]);

  const expectedResource = getMcpResourceUrl(origin);
  const parsedRes = parseStrictResource(resource, expectedResource);

  let error: string | null = null;
  if (duplicateParam) error = `Duplicate OAuth query parameter "${duplicateParam}" is not allowed.`;
  else if (responseType !== "code") error = "Only response_type=code is supported.";
  else if (!client) error = "Unknown OAuth client_id.";
  else if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    error = "Redirect URI does not match this registered client.";
  } else if (codeChallengeMethod !== "S256" || codeChallenge.length < 43 || codeChallenge.length > 128) {
    error = "PKCE S256 code_challenge is required.";
  } else if (!parsedRes.ok) {
    error = "Invalid OAuth resource parameter: does not match this shop's MCP endpoint.";
  }

  let redirectHost = "";
  if (!error) {
    try {
      redirectHost = new URL(redirectUri).origin;
    } catch {
      error = "Invalid redirect_uri.";
    }
  }

  let signedInUser: { name: string; username: string; role: string; mcpEnabled: boolean } | null = null;
  if (session?.user?.id) {
    const u = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { name: true, username: true, role: true, active: true, mcpEnabled: true, passwordHash: true, expiresAt: true },
    });
    if (u?.active && !isExpired(u) && passwordStamp(u.passwordHash) === session.user.passwordStamp) {
      signedInUser = { name: u.name, username: u.username, role: u.role, mcpEnabled: u.mcpEnabled };
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas p-4">
      <div className="w-full max-w-[460px] space-y-5 rounded-panel border border-line bg-surface p-8 shadow-panel">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-ink-muted">{settings.name}</p>
          <h1 className="mt-1 text-[22px] font-semibold tracking-[-0.01em] text-ink">
            Connect AI Assistant (MCP)
          </h1>
          <p className="mt-1 text-[15px] text-ink-muted">
            {error
              ? "This authorization request cannot be completed."
              : requestsWrite
                ? `${client!.clientName} wants to read your shop reports/stock and create guided entries like bills, quotations, purchases, payments, expenses, and transfers (no voids or deletes).`
                : `${client!.clientName} wants read-only access to your shop reports, stock, and ledgers.`}
          </p>
        </div>

        {error ? (
          <p className="rounded-control border border-bad/30 bg-bad-soft px-3.5 py-2.5 text-sm text-bad">
            {error}
          </p>
        ) : (
          <AuthorizeForm
            clientId={client!.clientId}
            clientName={client!.clientName}
            redirectUri={redirectUri}
            redirectHost={redirectHost}
            codeChallenge={codeChallenge}
            state={state}
            resource={parsedRes.ok && parsedRes.value ? parsedRes.value : ""}
            requestedScope={requestedScope}
            signedInUser={signedInUser}
          />
        )}
      </div>
    </main>
  );
}
