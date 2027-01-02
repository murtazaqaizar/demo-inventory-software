/**
 * Comprehensive verification suite for the Remote MCP Server + OAuth 2.1.
 *
 * SAFETY: Always loads .env.local first and HARD-REFUSES to run unless BOTH
 * DATABASE_URL and DIRECT_URL point at localhost / 127.0.0.1 / ::1.
 *
 * Usage:
 *   npm run verify:mcp                          # run all invariants + OAuth tests
 *   npm run verify:mcp -- --only=inv1           # run one invariant (for mutation tests)
 *   npm run verify:mcp -- --evidence=<out.json> # save one real call+reply per tool
 */
import dotenv from "dotenv";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Load .env.local FIRST so process.env points strictly to local scratch Postgres.
const envLocalPath = path.resolve(process.cwd(), ".env.local");
if (!fs.existsSync(envLocalPath)) {
  console.error("ABORT: .env.local does not exist. Refusing to touch .env (live DB).");
  process.exit(1);
}
dotenv.config({ path: envLocalPath, override: true });

function assertLocalUrl(name: string, val: string | undefined) {
  if (!val) {
    console.error(`ABORT: ${name} is not set.`);
    process.exit(1);
  }
  const host = new URL(val).hostname;
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
    console.error(`ABORT: ${name} points to non-local host "${host}". Refusing to run!`);
    process.exit(1);
  }
}

assertLocalUrl("DATABASE_URL", process.env.DATABASE_URL);
assertLocalUrl("DIRECT_URL", process.env.DIRECT_URL);

const BASE_URL = process.env.MCP_TEST_URL ?? "http://127.0.0.1:3077";
const MCP_URL = `${BASE_URL}/api/mcp`;

const argOf = (prefix: string) => process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
const ONLY = argOf("--only=");
const EVIDENCE_PATH = argOf("--evidence=");

// Apply shop timezone before constructing any local-time dates, matching src/instrumentation.ts.
const { applyAppTimeZone } = await import("../src/lib/timezone");
applyAppTimeZone();

// Dynamic imports AFTER env guard passes so Prisma connects strictly to localhost.
const { prisma } = await import("../src/lib/prisma");
const { issueAuthCode, sha256Hex } = await import("../src/lib/mcp/oauth");
const { getLocationStockMap, getStockMap } = await import("../src/lib/stock");
const { locStockKey } = await import("../src/lib/locations");
const { docTotal, getAging, getCustomerBalances, getLaterPaidByInvoice, PAYMENTS_WITH_CHEQUE, sumPaid } = await import(
  "../src/lib/receivables"
);
const { getIncomeStatement, getSalesTotals, resolvePeriod } = await import("../src/lib/reports");
const { getSalesReport } = await import("../src/lib/sales-report");
const { getAccountBalances } = await import("../src/lib/money-accounts");
const { getSupplierBalance, getSupplierBalances } = await import("../src/lib/suppliers");
const { buildStatement } = await import("../src/lib/statement");
const { lineAmount } = await import("../src/lib/qty");
const { runWithMcpActor } = await import("../src/lib/mcp/context");
const { undoAllMcpActionsInRange, undoMcpAction } = await import("../src/lib/mcp/undo");
const { buildPreviewUrl, verifyPreviewToken } = await import("../src/lib/mcp/preview-card");

let passed = 0;
let failed = 0;
const failures: string[] = [];

function assert(cond: unknown, label: string, detail?: string): asserts cond {
  if (cond) {
    passed++;
  } else {
    failed++;
    const msg = detail ? `${label} — ${detail}` : label;
    failures.push(msg);
    console.error(`  [FAIL] ${msg}`);
  }
}

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge };
}

async function mcpRpc(
  token: string | null,
  body: unknown,
  opts: { method?: string; extraHeaders?: Record<string, string>; url?: string } = {}
) {
  const headers: Record<string, string> = {
    Accept: "application/json, text/event-stream",
    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(opts.extraHeaders ?? {}),
  };
  const res = await fetch(opts.url ?? MCP_URL, {
    method: opts.method ?? "POST",
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json
  }
  return { status: res.status, headers: res.headers, text, json };
}

type ToolCallOutcome = {
  httpStatus: number;
  rpcError?: { code: number; message: string };
  isError: boolean;
  rawText: string;
  parsed: unknown;
};

async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolCallOutcome> {
  const res = await mcpRpc(token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const obj = res.json as
    | {
        error?: { code: number; message: string };
        result?: { isError?: boolean; content?: { type: string; text?: string }[] };
      }
    | null;
  if (obj?.error) {
    return {
      httpStatus: res.status,
      rpcError: obj.error,
      isError: true,
      rawText: obj.error.message,
      parsed: null,
    };
  }
  const rawText = obj?.result?.content?.[0]?.text ?? res.text;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    // plain text error
  }
  return {
    httpStatus: res.status,
    isError: Boolean(obj?.result?.isError),
    rawText,
    parsed,
  };
}

async function listTools(token: string) {
  const res = await mcpRpc(token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  const obj = res.json as {
    result?: {
      tools: {
        name: string;
        annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
      }[];
    };
  };
  return { status: res.status, tools: obj?.result?.tools ?? [], rawText: res.text };
}

async function mintOAuthTokenForUser(
  userId: string,
  clientName = "VerifyMCPTestClient",
  resource: string | undefined = MCP_URL,
  scope = "mcp:read"
): Promise<{ clientId: string; accessToken: string; refreshToken: string; tokenId: string }> {
  const regRes = await fetch(`${BASE_URL}/api/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: ["http://127.0.0.1:9999/cb"],
    }),
  });
  assert(regRes.status === 201, `DCR register (${clientName}) returns 201`, `got ${regRes.status}`);
  const reg = (await regRes.json()) as { client_id: string };

  const { verifier, challenge } = pkcePair();
  const code = await issueAuthCode({
    clientId: reg.client_id,
    userId,
    redirectUri: "http://127.0.0.1:9999/cb",
    codeChallenge: challenge,
    scope,
    resource,
  });

  const tokRes = await fetch(`${BASE_URL}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: reg.client_id,
      redirect_uri: "http://127.0.0.1:9999/cb",
      code_verifier: verifier,
      ...(resource ? { resource } : {}),
    }),
  });
  assert(tokRes.status === 200, `Token exchange (${clientName}) returns 200`, `got ${tokRes.status}`);
  const tok = (await tokRes.json()) as { access_token: string; refresh_token: string };
  const row = await prisma.oAuthToken.findUnique({
    where: { accessTokenHash: sha256Hex(tok.access_token) },
    select: { id: true },
  });
  assert(Boolean(row), `Issued token persisted hashed in OAuthToken`);
  return {
    clientId: reg.client_id,
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token,
    tokenId: row!.id,
  };
}

type TableSnap = Record<string, { count: number; maxUpdatedAt: string | null; maxCreatedAt: string | null }>;

async function snapshotAllTables(): Promise<TableSnap> {
  const tables = await prisma.$queryRaw<{ table_name: string }[]>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `;
  const cols = await prisma.$queryRaw<{ table_name: string; column_name: string }[]>`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name IN ('updatedAt', 'createdAt')
  `;
  const hasCol = new Set(cols.map((c) => `${c.table_name}.${c.column_name}`));
  const snap: TableSnap = {};

  for (const { table_name: t } of tables) {
    const q = `"${t.replace(/"/g, '""')}"`;
    const uExpr = hasCol.has(`${t}.updatedAt`) ? `MAX("updatedAt")::text` : `NULL::text`;
    const cExpr = hasCol.has(`${t}.createdAt`) ? `MAX("createdAt")::text` : `NULL::text`;
    const [r] = await prisma.$queryRawUnsafe<{ cnt: string; mu: string | null; mc: string | null }[]>(
      `SELECT COUNT(*)::text AS cnt, ${uExpr} AS mu, ${cExpr} AS mc FROM ${q}`
    );
    snap[t] = { count: Number(r.cnt), maxUpdatedAt: r.mu, maxCreatedAt: r.mc };
  }
  return snap;
}

const collectedOutputs: { label: string; text: string }[] = [];
const toolEvidence: { tool: string; args: Record<string, unknown>; status: number; isError: boolean; reply: unknown }[] = [];

const owner = await prisma.user.findFirstOrThrow({ where: { role: "OWNER", active: true } });
const staff = await prisma.user.findFirstOrThrow({ where: { role: "STAFF" } });
const originalStaff = {
  active: staff.active,
  mcpEnabled: staff.mcpEnabled,
  permissions: [...staff.permissions],
};

const createdClientIds: string[] = [];

console.log(`MCP Verification starting against ${BASE_URL} (DB host: ${new URL(process.env.DATABASE_URL!).hostname})`);

try {
  // ── OAuth Discovery, Consent UI, PKCE, Refresh Rotation & Family Revocation ──
  if (!ONLY || ONLY === "oauth" || ONLY === "inv1") {
    console.log("\n[OAuth 2.1 Discovery, Consent, PKCE & Refresh Rotation]");

    // Discovery + anti-spoofing (X-Forwarded-Host must NOT poison metadata!)
    const prm = await fetch(`${BASE_URL}/.well-known/oauth-protected-resource`, {
      headers: { "X-Forwarded-Host": "evil.attacker.com", "X-Forwarded-Proto": "https" },
    });
    const prmText = await prm.text();
    collectedOutputs.push({ label: "well-known/oauth-protected-resource", text: prmText });
    assert(prm.status === 200, "PRM discovery returns 200");
    const prmJson = JSON.parse(prmText) as { resource: string; authorization_servers: string[]; scopes_supported: string[] };
    assert(prmJson.resource === MCP_URL, "PRM resource ignores spoofed X-Forwarded-Host", prmJson.resource);
    assert(
      prmJson.scopes_supported.includes("mcp:read") && prmJson.scopes_supported.includes("mcp:write"),
      "PRM advertises mcp:read and mcp:write scopes"
    );

    const prmScoped = await fetch(`${BASE_URL}/.well-known/oauth-protected-resource/api/mcp`);
    assert(prmScoped.status === 200, "Path-scoped PRM discovery returns 200");

    const asMeta = await fetch(`${BASE_URL}/.well-known/oauth-authorization-server`);
    const asText = await asMeta.text();
    collectedOutputs.push({ label: "well-known/oauth-authorization-server", text: asText });
    assert(asMeta.status === 200, "AS metadata returns 200");
    const asJson = JSON.parse(asText) as { code_challenge_methods_supported: string[]; scopes_supported: string[] };
    assert(asJson.code_challenge_methods_supported.includes("S256"), "AS metadata advertises PKCE S256");
    assert(asJson.scopes_supported.includes("mcp:write"), "AS metadata advertises mcp:write scope");

    // DCR redirect URI rejections: non-HTTPS non-localhost, empty # fragment, userinfo
    for (const badUri of [
      "http://evil.example.com/cb",
      "https://example.com/cb#",
      "https://user:pass@example.com/cb",
    ]) {
      const badReg = await fetch(`${BASE_URL}/api/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Evil", redirect_uris: [badUri] }),
      });
      assert(badReg.status === 400, `DCR rejects bad redirect_uri (${badUri})`, `got ${badReg.status}`);
    }

    // Register client & test GET /oauth/authorize consent page
    const regRes = await fetch(`${BASE_URL}/api/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "PkceTest", redirect_uris: ["http://127.0.0.1:9999/cb"] }),
    });
    const reg = (await regRes.json()) as { client_id: string };
    createdClientIds.push(reg.client_id);

    const { verifier, challenge } = pkcePair();
    const authPageOk = await fetch(
      `${BASE_URL}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent("http://127.0.0.1:9999/cb")}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&scope=${encodeURIComponent("mcp:read mcp:write")}&resource=${encodeURIComponent(MCP_URL)}`
    );
    const authHtmlOk = await authPageOk.text();
    assert(authPageOk.status === 200, "GET /oauth/authorize valid request returns 200");
    assert(
      authHtmlOk.includes("http://127.0.0.1:9999/cb") &&
        authHtmlOk.includes("Verify redirect destination") &&
        authHtmlOk.includes("Read + Guided Data Entry"),
      "Consent page displays full redirect_uri, destination host, and access-level choice"
    );

    const authPageBadRes = await fetch(
      `${BASE_URL}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent("http://127.0.0.1:9999/cb")}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&resource=${encodeURIComponent("https://evil.example.com/api/mcp")}`
    );
    const authHtmlBadRes = await authPageBadRes.text();
    assert(authHtmlBadRes.includes("Invalid OAuth resource parameter"), "Consent page rejects foreign RFC 8707 resource");

    // Issue code and test PKCE + RFC 8707 + replay revocation
    const code = await issueAuthCode({
      clientId: reg.client_id,
      userId: owner.id,
      redirectUri: "http://127.0.0.1:9999/cb",
      codeChallenge: challenge,
      resource: MCP_URL,
    });

    // Foreign resource at token endpoint rejected with invalid_target
    const foreignRes = await fetch(`${BASE_URL}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: reg.client_id,
        redirect_uri: "http://127.0.0.1:9999/cb",
        code_verifier: verifier,
        resource: "https://other-shop.example.com/api/mcp",
      }),
    });
    assert(foreignRes.status === 400, "Token endpoint rejects foreign resource");
    const foreignResJson = (await foreignRes.json()) as { error: string };
    assert(foreignResJson.error === "invalid_target", "Foreign resource returns RFC 8707 invalid_target");

    // Wrong verifier rejected
    const badPkce = await fetch(`${BASE_URL}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: reg.client_id,
        redirect_uri: "http://127.0.0.1:9999/cb",
        code_verifier: "wrong_verifier_0123456789_abcdefghijklmnopqrstuvwxyz",
        resource: MCP_URL,
      }),
    });
    assert(badPkce.status === 400, "Token endpoint rejects wrong PKCE code_verifier");

    // Good verifier succeeds
    const goodTokRes = await fetch(`${BASE_URL}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: reg.client_id,
        redirect_uri: "http://127.0.0.1:9999/cb",
        code_verifier: verifier,
        resource: MCP_URL,
      }),
    });
    assert(goodTokRes.status === 200, "Token endpoint accepts valid PKCE verifier");
    const goodTok = (await goodTokRes.json()) as { access_token: string; refresh_token: string };

    // Replay same auth code MUST fail AND revoke the access token previously issued from it!
    const replay = await fetch(`${BASE_URL}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: reg.client_id,
        redirect_uri: "http://127.0.0.1:9999/cb",
        code_verifier: verifier,
        resource: MCP_URL,
      }),
    });
    assert(replay.status === 400, "Token endpoint rejects replayed authorization code");
    const revokedByCodeReplay = await mcpRpc(goodTok.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert(revokedByCodeReplay.status === 401, "Replaying auth code revokes previously issued access token");

    // Refresh token negative checks + rotation + family reuse revocation
    const rotTok = await mintOAuthTokenForUser(owner.id, "RefreshFamilyTest", MCP_URL);
    createdClientIds.push(rotTok.clientId);

    // Missing client_id on refresh_token must be refused
    const refNoClient = await fetch(`${BASE_URL}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rotTok.refreshToken }),
    });
    assert(refNoClient.status === 400, "refresh_token without client_id is rejected");

    // Wrong client_id on refresh_token must be refused
    const refWrongClient = await fetch(`${BASE_URL}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: rotTok.refreshToken,
        client_id: "mcp_wrong_client",
      }),
    });
    assert(refWrongClient.status === 400, "refresh_token with wrong client_id is rejected");

    // Valid refresh rotates token and invalidates old access token
    const refRes = await fetch(`${BASE_URL}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: rotTok.refreshToken,
        client_id: rotTok.clientId,
        resource: MCP_URL,
      }),
    });
    assert(refRes.status === 200, "Refresh token grant rotates tokens");
    const rotated = (await refRes.json()) as { access_token: string; refresh_token: string; scope: string };
    assert(rotated.scope === "mcp:read", "Refresh on mcp:read token cannot escalate scope", rotated.scope);
    const oldAfterRotate = await mcpRpc(rotTok.accessToken, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert(oldAfterRotate.status === 401, "Old access token revoked after refresh rotation");

    // Replaying the OLD rotated refresh token MUST revoke the entire family (including `rotated.access_token`)!
    const refReplay = await fetch(`${BASE_URL}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: rotTok.refreshToken,
        client_id: rotTok.clientId,
        resource: MCP_URL,
      }),
    });
    assert(refReplay.status === 400, "Replaying rotated refresh token is rejected");
    const familyRevoked = await mcpRpc(rotated.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert(familyRevoked.status === 401, "Refresh token reuse detection revokes entire token family");
  }

  // Mint clean owner tokens: read-only (mcp:read) and read+write (mcp:read mcp:write)
  const ownerTok = await mintOAuthTokenForUser(owner.id, "VerifyOwnerRead", MCP_URL, "mcp:read");
  createdClientIds.push(ownerTok.clientId);
  const ownerWriteTok = await mintOAuthTokenForUser(owner.id, "VerifyOwnerWrite", MCP_URL, "mcp:read mcp:write");
  createdClientIds.push(ownerWriteTok.clientId);

  // ── Invariant 1: No auth, no access ─────────────────────────────────────
  if (!ONLY || ONLY === "inv1") {
    console.log("\n[Invariant 1] No auth, no access");
    const noAuthPost = await mcpRpc(null, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert(noAuthPost.status === 401, "POST /api/mcp without token returns 401", `got ${noAuthPost.status}`);
    const wwwNoAuth = noAuthPost.headers.get("www-authenticate") ?? "";
    assert(wwwNoAuth.includes("resource_metadata="), "401 includes WWW-Authenticate resource_metadata header");
    assert(!wwwNoAuth.includes("invalid_token"), "RFC 6750 §3.1: 401 without Authorization omits error=invalid_token");
    assert(!noAuthPost.text.includes("get_shop_context") && !noAuthPost.text.includes("Demo Traders"), "401 leaks no tools or shop data");

    const noAuthGet = await mcpRpc(null, undefined, { method: "GET" });
    assert(noAuthGet.status === 401, "GET /api/mcp without token returns 401");

    const noAuthDel = await mcpRpc(null, undefined, { method: "DELETE" });
    assert(noAuthDel.status === 401, "DELETE /api/mcp without token returns 401");

    const badToken = await mcpRpc("mcp_at_invalid_bogus_token_1234567890", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_shop_context", arguments: {} },
    });
    assert(badToken.status === 401, "Invalid Bearer token returns 401");
    assert((badToken.headers.get("www-authenticate") ?? "").includes('error="invalid_token"'), "401 with bad Bearer includes error=invalid_token");

    const queryToken = await mcpRpc(
      null,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { url: `${MCP_URL}?access_token=${encodeURIComponent(ownerTok.accessToken)}` }
    );
    assert(queryToken.status === 401, "Query-string access_token without Bearer header is refused (401)");

    // Expired token refused
    const expTok = await mintOAuthTokenForUser(owner.id, "ExpiredClient", MCP_URL);
    createdClientIds.push(expTok.clientId);
    await prisma.oAuthToken.update({
      where: { id: expTok.tokenId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const expRes = await mcpRpc(expTok.accessToken, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert(expRes.status === 401, "Expired token returns 401");

    // Revoked token refused
    const revTok = await mintOAuthTokenForUser(owner.id, "RevokedClient", MCP_URL);
    createdClientIds.push(revTok.clientId);
    await prisma.oAuthToken.update({
      where: { id: revTok.tokenId },
      data: { revokedAt: new Date() },
    });
    const revRes = await mcpRpc(revTok.accessToken, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert(revRes.status === 401, "Revoked token returns 401");

    // Foreign-resource token cannot bypass audience check even with spoofed X-Forwarded-Host!
    const foreignTok = await mintOAuthTokenForUser(owner.id, "ForeignResourceClient", MCP_URL);
    createdClientIds.push(foreignTok.clientId);
    await prisma.oAuthToken.update({
      where: { id: foreignTok.tokenId },
      data: { resource: "https://other-shop.example.com/api/mcp" },
    });
    const spoofedRes = await mcpRpc(
      foreignTok.accessToken,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { extraHeaders: { "X-Forwarded-Proto": "https", "X-Forwarded-Host": "other-shop.example.com" } }
    );
    assert(spoofedRes.status === 401, "Spoofed X-Forwarded-Host cannot bypass RFC 8707 resource check");
  }

  // ── Invariant 2: Permissions match the app ──────────────────────────────
  if (!ONLY || ONLY === "inv2") {
    console.log("\n[Invariant 2] Permissions match the app");

    // Staff with mcpEnabled=false cannot obtain a token
    await prisma.user.update({ where: { id: staff.id }, data: { mcpEnabled: false, active: true } });
    const regS = await fetch(`${BASE_URL}/api/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "StaffDenied", redirect_uris: ["http://127.0.0.1:9999/cb"] }),
    });
    const regSJson = (await regS.json()) as { client_id: string };
    createdClientIds.push(regSJson.client_id);
    const pkceS = pkcePair();
    const deniedCode = await issueAuthCode({
      clientId: regSJson.client_id,
      userId: staff.id,
      redirectUri: "http://127.0.0.1:9999/cb",
      codeChallenge: pkceS.challenge,
      resource: MCP_URL,
    });
    const deniedTok = await fetch(`${BASE_URL}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: deniedCode,
        client_id: regSJson.client_id,
        redirect_uri: "http://127.0.0.1:9999/cb",
        code_verifier: pkceS.verifier,
        resource: MCP_URL,
      }),
    });
    assert(deniedTok.status === 400, "Staff with mcpEnabled=false is refused at token exchange");

    // Staff with ZERO permissions: cannot access list_money_accounts or moneyAccounts in get_shop_context
    await prisma.user.update({
      where: { id: staff.id },
      data: { mcpEnabled: true, active: true, permissions: [] },
    });
    const staffTok = await mintOAuthTokenForUser(staff.id, "StaffLimited", MCP_URL);
    createdClientIds.push(staffTok.clientId);

    const zeroTools = await listTools(staffTok.accessToken);
    const zeroNames = new Set(zeroTools.tools.map((t) => t.name));
    assert(!zeroNames.has("list_money_accounts"), "Staff with permissions=[] does NOT see list_money_accounts");
    const zeroMa = await callTool(staffTok.accessToken, "list_money_accounts", {});
    assert(zeroMa.isError || Boolean(zeroMa.rpcError), "Staff with permissions=[] cannot call list_money_accounts");
    const zeroCtx = await callTool(staffTok.accessToken, "get_shop_context", {});
    assert(!zeroCtx.rawText.includes("moneyAccounts"), "Staff with permissions=[] sees no moneyAccounts in get_shop_context");

    // Grant products + billing + quotations + stockLedger (NO costs, reports, customers, aging, cashBank, expenses, suppliers)
    await prisma.user.update({
      where: { id: staff.id },
      data: { permissions: ["products", "billing", "quotations", "stockLedger"] },
    });

    const staffToolsRes = await listTools(staffTok.accessToken);
    const staffToolNames = new Set(staffToolsRes.tools.map((t) => t.name));
    assert(staffToolNames.has("search_products"), "Staff with 'products' sees search_products");
    assert(staffToolNames.has("list_invoices"), "Staff with 'billing' sees list_invoices");
    assert(!staffToolNames.has("get_income_statement"), "Staff without 'reports'+'costs' does NOT see get_income_statement");
    assert(!staffToolNames.has("get_sales_report"), "Staff without 'reports' does NOT see get_sales_report");
    assert(!staffToolNames.has("search_customers"), "Staff without 'customers' does NOT see search_customers");
    assert(!staffToolNames.has("get_receivables_aging"), "Staff without 'aging' does NOT see get_receivables_aging");
    assert(!staffToolNames.has("list_expenses"), "Staff without 'expenses' does NOT see list_expenses");
    assert(!staffToolNames.has("list_cash_bank_movements"), "Staff without 'cashBank' does NOT see list_cash_bank_movements");

    for (const forbidden of ["get_income_statement", "search_customers", "list_expenses", "get_receivables_aging"]) {
      const r = await callTool(staffTok.accessToken, forbidden, {});
      assert(r.isError || Boolean(r.rpcError), `Direct call to forbidden tool ${forbidden} is refused`);
    }

    // Cost redaction across ALL 5 cost-bearing tools: search_products, get_stock_summary, get_invoice_detail, list_quotations, get_stock_ledger
    const sampleInv = await prisma.invoice.findFirstOrThrow({ where: { status: "ACTIVE" } });
    const sampleProd = await prisma.product.findFirstOrThrow({ where: { active: true } });

    const sp = await callTool(staffTok.accessToken, "search_products", { limit: 5 });
    assert(!sp.isError && !sp.rawText.includes("latestCost"), "Staff without 'costs' sees no latestCost in search_products");

    const ss = await callTool(staffTok.accessToken, "get_stock_summary", { limit: 5 });
    assert(!ss.isError && !ss.rawText.includes("valuation") && !ss.rawText.includes("latestCost"), "Staff without 'costs' sees no valuation/cost in get_stock_summary");

    const invDet = await callTool(staffTok.accessToken, "get_invoice_detail", { invoiceId: sampleInv.id });
    assert(!invDet.isError && !invDet.rawText.includes("unitCost"), "Staff without 'costs' sees no unitCost in get_invoice_detail");

    const quots = await callTool(staffTok.accessToken, "list_quotations", { limit: 5 });
    assert(!quots.isError && !quots.rawText.includes("unitCost"), "Staff without 'costs' sees no unitCost in list_quotations");

    const sledg = await callTool(staffTok.accessToken, "get_stock_ledger", { productId: sampleProd.id, limit: 5 });
    assert(!sledg.isError && !sledg.rawText.includes('"cost"'), "Staff without 'costs' sees no cost in get_stock_ledger");

    // Money accounts without cashBank hides balances, details, isMain, totals, and refuses includeInactive
    const ma = await callTool(staffTok.accessToken, "list_money_accounts", {});
    assert(
      !ma.isError && !ma.rawText.includes('"balance"') && !ma.rawText.includes('"totals"') && !ma.rawText.includes('"detail"'),
      "Staff without 'cashBank' sees no balances/totals/detail in list_money_accounts"
    );
    const maInact = await callTool(staffTok.accessToken, "list_money_accounts", { includeInactive: true });
    assert(maInact.isError, "Staff without 'cashBank' is refused includeInactive=true on list_money_accounts");

    // Dashboard omits unauthorized sections
    const dash = await callTool(staffTok.accessToken, "get_dashboard_summary", {});
    assert(!dash.isError, "Staff get_dashboard_summary succeeds");
    const dashObj = dash.parsed as Record<string, unknown>;
    assert("sales" in dashObj && "inventory" in dashObj, "Staff dashboard includes permitted sales + inventory");
    assert(
      !("receivables" in dashObj) && !("cashBank" in dashObj) && !("payables" in dashObj) && !("cheques" in dashObj),
      "Staff dashboard omits unpermitted receivables/cashBank/payables/cheques"
    );

    // Grant 'reports' WITHOUT 'costs' live — takes effect immediately on existing token!
    await prisma.user.update({
      where: { id: staff.id },
      data: { permissions: ["products", "billing", "reports"] },
    });
    const sr = await callTool(staffTok.accessToken, "get_sales_report", { view: "brand" });
    assert(!sr.isError, "Staff with live-added 'reports' can call get_sales_report");
    assert(!sr.rawText.includes('"cogs"') && !sr.rawText.includes('"profit"'), "Staff with 'reports' but no 'costs' gets cogs/profit redacted");
    const incDenied = await callTool(staffTok.accessToken, "get_income_statement", {});
    assert(incDenied.isError || Boolean(incDenied.rpcError), "Staff with 'reports' but no 'costs' still cannot call get_income_statement");

    // Flipping mcpEnabled=false live immediately rejects active token AND refresh!
    await prisma.user.update({ where: { id: staff.id }, data: { mcpEnabled: false } });
    const afterMcpOff = await mcpRpc(staffTok.accessToken, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert(afterMcpOff.status === 401, "Flipping mcpEnabled=false live immediately refuses active token (401)");
    const refAfterMcpOff = await fetch(`${BASE_URL}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: staffTok.refreshToken,
        client_id: staffTok.clientId,
      }),
    });
    assert(refAfterMcpOff.status === 400, "Refresh token refused when mcpEnabled=false");

    // Re-enable mcpEnabled, deactivate staff -> immediately refused
    await prisma.user.update({ where: { id: staff.id }, data: { mcpEnabled: true, active: false } });
    const afterDeact = await mcpRpc(staffTok.accessToken, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert(afterDeact.status === 401, "Deactivated staff token is immediately refused (401)");

    await prisma.user.update({ where: { id: staff.id }, data: originalStaff });
  }

  // ── Invariant 3: Read-only tools & write previews never write ───────────
  const needReadSuite = !ONLY || ONLY === "inv3" || ONLY === "inv5" || ONLY === "inv7";
  if (needReadSuite) {
    console.log("\n[Invariant 3] All 30 read-only tools + write previews execute with ZERO DB writes");

    const ownerToolsRes = await listTools(ownerTok.accessToken);
    assert(ownerToolsRes.status === 200, "Owner read-only tools/list returns 200");
    assert(ownerToolsRes.tools.length === 33, "Read-only token sees strictly 33 read-only tools", `got ${ownerToolsRes.tools.length}`);
    for (const t of ownerToolsRes.tools) {
      assert(
        t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false,
        `Read-only tool ${t.name} is strictly marked readOnlyHint=true, destructiveHint=false`
      );
    }

    // Read-only token (mcp:read) MUST be refused on all write tools
    for (const writeName of [
      "record_expense",
      "record_customer_payment",
      "record_supplier_payment",
      "record_cheque",
      "create_invoice",
      "create_quotation",
      "create_purchase",
      "create_purchase_order",
      "create_return",
      "create_stock_transfer",
      "create_customer",
      "create_supplier",
      "create_product",
      "void_invoice",
      "set_cheque_status",
      "adjust_stock",
      "cash_bank_transfer",
      "add_money_account",
      "void_purchase",
      "void_expense",
      "reverse_customer_payment",
      "create_category",
      "edit_product",
    ]) {
      const wr = await callTool(ownerTok.accessToken, writeName, {});
      assert(wr.isError || Boolean(wr.rpcError), `Read-only token refused on ${writeName}`);
    }

    const sampleProduct = await prisma.product.findFirstOrThrow({
      where: { active: true, colors: { none: {} } },
      orderBy: { code: "asc" },
    });
    const sampleCustomer = await prisma.customer.findFirstOrThrow({
      where: { isCashCustomer: false, active: true },
      orderBy: { name: "asc" },
    });
    const sampleSupplier = await prisma.supplier.findFirstOrThrow({ where: { active: true }, orderBy: { name: "asc" } });
    const sampleInvoice = await prisma.invoice.findFirstOrThrow({ where: { status: "ACTIVE" }, orderBy: { number: "desc" } });
    const samplePurchase = await prisma.purchase.findFirstOrThrow({ where: { status: "ACTIVE" }, orderBy: { number: "desc" } });
    const sampleQuotation = await prisma.quotation.findFirst({ orderBy: { number: "desc" } });
    const samplePO = await prisma.purchaseOrder.findFirst({ orderBy: { number: "desc" } });
    const sampleTransfer = await prisma.stockTransfer.findFirst({ orderBy: { number: "desc" } });

    const beforeSnap = await snapshotAllTables();

    const calls: { name: string; args: Record<string, unknown> }[] = [
      { name: "get_shop_context", args: {} },
      { name: "search_products", args: { limit: 15 } },
      { name: "search_customers", args: { limit: 15 } },
      { name: "get_customer_last_prices", args: { customerId: sampleCustomer.id, limit: 10 } },
      { name: "search_suppliers", args: { limit: 15 } },
      { name: "list_money_accounts", args: {} },
      { name: "list_invoices", args: { limit: 10 } },
      { name: "get_invoice_detail", args: { invoiceId: sampleInvoice.id } },
      { name: "get_dashboard_summary", args: {} },
      { name: "get_income_statement", args: { month: "2026-12" } },
      { name: "get_sales_report", args: { view: "brand", from: "2026-01-01", to: "2026-12-31" } },
      { name: "get_receivables_aging", args: { includeBills: true } },
      { name: "get_customer_statement", args: { customerId: sampleCustomer.id } },
      { name: "get_supplier_statement", args: { supplierId: sampleSupplier.id } },
      { name: "get_stock_summary", args: { limit: 20 } },
      { name: "get_stock_ledger", args: { productId: sampleProduct.id, limit: 15 } },
      { name: "list_cash_bank_movements", args: { limit: 10 } },
      { name: "list_cheques", args: { limit: 10 } },
      { name: "list_expenses", args: { limit: 10 } },
      { name: "list_quotations", args: { limit: 10 } },
      { name: "list_purchase_orders", args: { limit: 10 } },
      { name: "list_purchases", args: { limit: 10 } },
      { name: "get_purchase_detail", args: { purchaseId: samplePurchase.id } },
      { name: "list_returns", args: { limit: 10 } },
      { name: "list_transfers", args: { limit: 10 } },
      ...(sampleTransfer ? [{ name: "get_transfer_detail", args: { transferId: sampleTransfer.id } }] : []),
      ...(sampleQuotation ? [{ name: "get_quotation_detail", args: { quotationId: sampleQuotation.id } }] : []),
      ...(samplePO ? [{ name: "get_purchase_order_detail", args: { purchaseOrderId: samplePO.id } }] : []),
      { name: "list_ai_activity", args: { limit: 10 } },
      { name: "list_audit_log", args: { limit: 10 } },
    ];

    const repliesByTool = new Map<string, ToolCallOutcome>();
    for (const c of calls) {
      const out = await callTool(ownerTok.accessToken, c.name, c.args);
      assert(out.httpStatus === 200 && !out.isError && !out.rpcError, `Tool ${c.name} succeeds`, out.rawText.slice(0, 200));
      repliesByTool.set(c.name, out);
      collectedOutputs.push({ label: `tool:${c.name}`, text: out.rawText });
      toolEvidence.push({ tool: c.name, args: c.args, status: out.httpStatus, isError: out.isError, reply: out.parsed });
    }

    // Also prove all 13 write tools in mode='preview' perform ZERO DB writes!
    const sampleCategory = await prisma.category.findFirstOrThrow({ orderBy: { name: "asc" } });
    const allLocs = await prisma.location.findMany({ orderBy: { name: "asc" } });
    const fromLoc = allLocs.find((l) => l.id === "loc_shop") ?? allLocs[0];
    const toLoc = allLocs.find((l) => l.id !== fromLoc.id) ?? allLocs[0];
    const previewLocStock = await getLocationStockMap([sampleProduct.id]);
    const hasPreviewTransferStock = (previewLocStock.get(locStockKey(sampleProduct.id, null, fromLoc.id)) ?? 0) >= 1000;
    const previewCalls: { name: string; args: Record<string, unknown> }[] = [
      { name: "record_expense", args: { mode: "preview", category: "Transport", amountRs: 500, note: "Preview only" } },
      { name: "record_customer_payment", args: { mode: "preview", customerId: sampleCustomer.id, amountRs: 500, method: "CASH" } },
      { name: "record_supplier_payment", args: { mode: "preview", supplierId: sampleSupplier.id, amountRs: 400, method: "BANK" } },
      { name: "record_cheque", args: { mode: "preview", number: "PREV-001", bank: "HBL", amountRs: 2500, direction: "RECEIVED" } },
      { name: "create_customer", args: { mode: "preview", name: "Preview Customer XYZ", phone: "0300-1234567" } },
      { name: "create_supplier", args: { mode: "preview", name: "Preview Supplier XYZ", phone: "0300-7654321" } },
      { name: "create_product", args: { mode: "preview", categoryId: sampleCategory.id, size: "99 inch", variant: "PreviewOnly" } },
      { name: "create_quotation", args: { mode: "preview", customerId: sampleCustomer.id, items: [{ productId: sampleProduct.id, qty: 2, rateRs: 500 }] } },
      { name: "create_invoice", args: { mode: "preview", customerId: sampleCustomer.id, items: [{ productId: sampleProduct.id, qty: 2, rateRs: 500 }] } },
      { name: "create_purchase", args: { mode: "preview", supplierId: sampleSupplier.id, paidBy: "CREDIT", items: [{ productId: sampleProduct.id, qty: 2, unitCostRs: 100 }] } },
      { name: "create_purchase_order", args: { mode: "preview", vendorName: "Preview Vendor", lines: [{ description: "Test Item", qty: 5, rateRs: 200 }] } },
      { name: "create_return", args: { mode: "preview", customerId: sampleCustomer.id, items: [{ productId: sampleProduct.id, qty: 1, rateRs: 500 }] } },
      ...(fromLoc.id !== toLoc.id && hasPreviewTransferStock
        ? [{ name: "create_stock_transfer", args: { mode: "preview", fromLocationId: fromLoc.id, toLocationId: toLoc.id, items: [{ productId: sampleProduct.id, qty: 1 }] } }]
        : []),
    ];
    for (const pc of previewCalls) {
      const out = await callTool(ownerWriteTok.accessToken, pc.name, pc.args);
      assert(out.httpStatus === 200 && !out.isError && !out.rpcError, `Write preview ${pc.name} succeeds`, out.rawText.slice(0, 200));
      collectedOutputs.push({ label: `preview:${pc.name}`, text: out.rawText });
    }

    const afterSnap = await snapshotAllTables();
    const diffTables: string[] = [];
    for (const t of Object.keys(beforeSnap)) {
      const a = beforeSnap[t];
      const b = afterSnap[t];
      if (!b || a.count !== b.count || a.maxUpdatedAt !== b.maxUpdatedAt || a.maxCreatedAt !== b.maxCreatedAt) {
        diffTables.push(`${t}: before=${JSON.stringify(a)} after=${JSON.stringify(b)}`);
      }
    }
    assert(diffTables.length === 0, "Invariant 3: ZERO tables changed (row counts, updatedAt, createdAt identical)", diffTables.join("; "));

    // ── Invariant 5: Same numbers as the UI ───────────────────────────────
    if (!ONLY || ONLY === "inv5") {
      console.log("\n[Invariant 5] Same numbers as the UI");

      // 5a. Stock per product AND sum(byLocation) === totalStockMilli
      const uiStock = await getStockMap();
      const mcpProducts = (repliesByTool.get("search_products")!.parsed as {
        products: { id: string; code: string; totalStockMilli: number; byLocation: { qtyMilli: number }[] }[];
      }).products;
      for (const p of mcpProducts) {
        const expected = uiStock.get(p.id) ?? 0;
        assert(p.totalStockMilli === expected, `Stock parity for ${p.code} (${p.totalStockMilli} === ${expected})`);
        const locSum = p.byLocation.reduce((s, l) => s + l.qtyMilli, 0);
        assert(locSum === p.totalStockMilli, `Location sum === totalStock for ${p.code} (${locSum} === ${p.totalStockMilli})`);
      }

      // 5b. Stock summary total valuation parity
      // Every product: a hidden one that still holds stock counts, as on the Reports page.
      const everyProd = await prisma.product.findMany({ select: { id: true, latestCostPaisa: true } });
      const uiVal = everyProd.reduce((s, p) => s + lineAmount(uiStock.get(p.id) ?? 0, p.latestCostPaisa), 0);
      const mcpStockSum = repliesByTool.get("get_stock_summary")!.parsed as { totalValuation: { paisa: number } };
      assert(mcpStockSum.totalValuation.paisa === uiVal, `Stock summary valuation parity (${mcpStockSum.totalValuation.paisa} === ${uiVal})`);

      // 5c. Stock ledger closing matches product stock
      const mcpLedger = repliesByTool.get("get_stock_ledger")!.parsed as {
        ledgers: { productId: string; closingMilli: number }[];
      };
      assert(
        mcpLedger.ledgers[0]?.closingMilli === (uiStock.get(sampleProduct.id) ?? 0),
        `Stock ledger closing parity (${mcpLedger.ledgers[0]?.closingMilli} === ${uiStock.get(sampleProduct.id) ?? 0})`
      );

      // 5d. Customer balances & statement
      const uiBalances = await getCustomerBalances();
      const mcpCustomers = (repliesByTool.get("search_customers")!.parsed as {
        customers: { id: string; name: string; balance: { paisa: number } }[];
      }).customers;
      for (const c of mcpCustomers) {
        const expected = uiBalances.get(c.id) ?? 0;
        assert(c.balance.paisa === expected, `Customer balance parity for ${c.name} (${c.balance.paisa} === ${expected})`);
      }

      const uiStmt = await buildStatement(sampleCustomer.id);
      const mcpStmt = repliesByTool.get("get_customer_statement")!.parsed as {
        currentBalance: { paisa: number };
        closingBalance: { paisa: number };
      };
      assert(
        mcpStmt.currentBalance.paisa === uiStmt!.totals.outstanding &&
          mcpStmt.closingBalance.paisa === uiStmt!.closing,
        `Customer statement parity (${mcpStmt.currentBalance.paisa} === ${uiStmt!.totals.outstanding})`
      );

      // 5e. Invoice total & owing parity
      const invDb = await prisma.invoice.findUniqueOrThrow({
        where: { id: sampleInvoice.id },
        include: { items: true, payments: PAYMENTS_WITH_CHEQUE },
      });
      const laterPaid = await getLaterPaidByInvoice([invDb.customerId]);
      const uiInvTotal = docTotal(invDb);
      const uiInvOwing = Math.max(0, uiInvTotal - sumPaid(invDb.payments) - (laterPaid.get(invDb.id) ?? 0));
      const mcpInv = repliesByTool.get("get_invoice_detail")!.parsed as {
        total: { paisa: number };
        owing: { paisa: number };
      };
      assert(mcpInv.total.paisa === uiInvTotal, `Invoice #${invDb.number} total parity (${mcpInv.total.paisa} === ${uiInvTotal})`);
      assert(mcpInv.owing.paisa === uiInvOwing, `Invoice #${invDb.number} owing parity (${mcpInv.owing.paisa} === ${uiInvOwing})`);

      // 5f. Dashboard sales & cashBank parity
      const now = new Date();
      const uiDashSales = await getSalesTotals({
        startToday: new Date(now.getFullYear(), now.getMonth(), now.getDate()),
        startMonth: new Date(now.getFullYear(), now.getMonth(), 1),
        startLastMonth: new Date(now.getFullYear(), now.getMonth() - 1, 1),
        endLastMonth: new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999),
      });
      const mcpDash = repliesByTool.get("get_dashboard_summary")!.parsed as {
        sales: { today: { paisa: number }; thisMonth: { paisa: number }; lastMonth: { paisa: number } };
        cashBank: { combined: { paisa: number } };
      };
      const uiAccounts = await getAccountBalances();
      const uiCombinedCash = uiAccounts.reduce((s, a) => s + a.balancePaisa, 0);
      assert(
        mcpDash.sales.today.paisa === uiDashSales.today &&
          mcpDash.sales.thisMonth.paisa === uiDashSales.month &&
          mcpDash.sales.lastMonth.paisa === uiDashSales.lastMonth,
        `Dashboard sales parity (month ${mcpDash.sales.thisMonth.paisa} === ${uiDashSales.month})`
      );
      assert(mcpDash.cashBank.combined.paisa === uiCombinedCash, `Dashboard Cash+Bank parity (${mcpDash.cashBank.combined.paisa} === ${uiCombinedCash})`);

      // 5g. Income statement parity
      const period = resolvePeriod({ month: "2026-12" });
      const uiIncome = await getIncomeStatement(period.from, period.to);
      const mcpIncome = repliesByTool.get("get_income_statement")!.parsed as {
        statement: { sales: { paisa: number }; cogs: { paisa: number }; expenses: { paisa: number }; netProfit: { paisa: number } };
      };
      assert(
        mcpIncome.statement.sales.paisa === uiIncome.statement.salesPaisa &&
          mcpIncome.statement.cogs.paisa === uiIncome.statement.cogsPaisa &&
          mcpIncome.statement.expenses.paisa === uiIncome.statement.expensesPaisa &&
          mcpIncome.statement.netProfit.paisa === uiIncome.statement.netPaisa,
        `Income statement 2026-12 parity (net ${mcpIncome.statement.netProfit.paisa} === ${uiIncome.statement.netPaisa})`
      );

      // 5h. Sales report parity
      const uiSales = await getSalesReport({
        from: new Date("2026-01-01T00:00:00"),
        to: new Date("2026-12-31T23:59:59.999"),
        view: "brand",
      });
      const mcpSales = repliesByTool.get("get_sales_report")!.parsed as {
        totals: { net: { paisa: number }; profit: { paisa: number } };
      };
      assert(
        mcpSales.totals.net.paisa === uiSales.totals.netPaisa && mcpSales.totals.profit.paisa === uiSales.totals.profitPaisa,
        `Sales report 2026 parity (net ${mcpSales.totals.net.paisa} === ${uiSales.totals.netPaisa})`
      );

      // 5i. Aging grand total parity
      const uiAging = await getAging();
      const uiAgingTotal = uiAging.reduce((s, r) => s + r.total, 0);
      const mcpAging = repliesByTool.get("get_receivables_aging")!.parsed as { grandTotal: { paisa: number } };
      assert(mcpAging.grandTotal.paisa === uiAgingTotal, `Aging grand total parity (${mcpAging.grandTotal.paisa} === ${uiAgingTotal})`);

      // 5j. Cash & Bank balances parity
      const mcpAccounts = (repliesByTool.get("list_money_accounts")!.parsed as {
        accounts: { id: string; name: string; balance: { paisa: number } }[];
      }).accounts;
      for (const a of mcpAccounts) {
        const expected = uiAccounts.find((x) => x.id === a.id)!.balancePaisa;
        assert(a.balance.paisa === expected, `Account balance parity for ${a.name} (${a.balance.paisa} === ${expected})`);
      }

      // 5k. Supplier payables & statement parity
      const uiSupBal = await getSupplierBalances();
      const mcpSups = (repliesByTool.get("search_suppliers")!.parsed as {
        suppliers: { id: string; name: string; payable: { paisa: number } }[];
      }).suppliers;
      for (const s of mcpSups) {
        const expected = uiSupBal.get(s.id) ?? 0;
        assert(s.payable.paisa === expected, `Supplier payable parity for ${s.name} (${s.payable.paisa} === ${expected})`);
      }
      const uiSupStmtBal = await getSupplierBalance(sampleSupplier.id);
      const mcpSupStmt = repliesByTool.get("get_supplier_statement")!.parsed as { payable: { paisa: number } };
      assert(mcpSupStmt.payable.paisa === uiSupStmtBal, `Supplier statement payable parity (${mcpSupStmt.payable.paisa} === ${uiSupStmtBal})`);

      // 5l. Expenses full-filter total parity
      const uiExpAgg = await prisma.expense.aggregate({
        where: { voidedAt: null, personal: false },
        _sum: { amountPaisa: true },
      });
      const mcpExp = repliesByTool.get("list_expenses")!.parsed as { businessExpensesTotal: { paisa: number } };
      assert(
        mcpExp.businessExpensesTotal.paisa === (uiExpAgg._sum.amountPaisa ?? 0),
        `Expenses business total parity (${mcpExp.businessExpensesTotal.paisa} === ${uiExpAgg._sum.amountPaisa ?? 0})`
      );
    }
  }

  // ── Invariant 4: Phase 2A + 2B Write Tools via Server Actions + Double-Call Idempotency ──
  if (!ONLY || ONLY === "inv4" || ONLY === "inv7") {
    console.log("\n[Invariant 4] Phase 2A + 2B Write Tools via App Server Actions + Double-Call Idempotency");

    const ownerWriteTools = await listTools(ownerWriteTok.accessToken);
    assert(ownerWriteTools.tools.length === 64, "Owner mcp:read+write token sees all 64 tools (33 read + 31 writes)", `got ${ownerWriteTools.tools.length}`);
    const expectedDestructive = new Set(["void_invoice", "void_purchase", "void_expense", "reverse_customer_payment"]);
    for (const t of ownerWriteTools.tools) {
      const wantDestructive = expectedDestructive.has(t.name);
      assert(
        Boolean(t.annotations?.destructiveHint) === wantDestructive,
        `Tool ${t.name} has destructiveHint=${wantDestructive}`
      );
    }

    // Staff with mcp:write scope still restricted strictly by app permissions + owner-only guards!
    await prisma.user.update({
      where: { id: staff.id },
      data: { mcpEnabled: true, active: true, permissions: ["expenses", "expenseAdd", "customers", "customerEdit", "products", "productEdit"] },
    });
    const staffWriteTok = await mintOAuthTokenForUser(staff.id, "StaffWriteLimited", MCP_URL, "mcp:read mcp:write");
    createdClientIds.push(staffWriteTok.clientId);
    const swTools = new Set((await listTools(staffWriteTok.accessToken)).tools.map((t) => t.name));
    assert(swTools.has("record_expense") && swTools.has("create_customer") && swTools.has("create_product"), "Staff sees permitted write tools");
    assert(
      !swTools.has("record_customer_payment") &&
        !swTools.has("record_supplier_payment") &&
        !swTools.has("record_cheque") &&
        !swTools.has("create_invoice") &&
        !swTools.has("create_purchase"),
      "Staff without those permissions does NOT see other write tools"
    );
    const swDenied = await callTool(staffWriteTok.accessToken, "record_cheque", {
      mode: "preview",
      number: "X1",
      bank: "HBL",
      amountRs: 100,
      direction: "RECEIVED",
    });
    assert(swDenied.isError || Boolean(swDenied.rpcError), "Staff without chequeAdd refused on record_cheque");
    const swOpeningDenied = await callTool(staffWriteTok.accessToken, "create_customer", {
      mode: "preview",
      name: "Staff Blocked Cust",
      openingBalanceRs: 5000,
    });
    assert(swOpeningDenied.isError, "Staff refused from setting openingBalanceRs on create_customer");
    const swLimitDenied = await callTool(staffWriteTok.accessToken, "create_customer", {
      mode: "preview",
      name: "Staff Blocked Limit",
      creditLimitRs: 10000,
    });
    assert(swLimitDenied.isError, "Staff refused from setting creditLimitRs on create_customer");
    const sampleCatForStaff = await prisma.category.findFirstOrThrow({ orderBy: { name: "asc" } });
    const swCostDenied = await callTool(staffWriteTok.accessToken, "create_product", {
      mode: "preview",
      categoryId: sampleCatForStaff.id,
      size: "StaffBlocked",
      initialCostRs: 500,
    });
    assert(swCostDenied.isError, "Staff without 'costs' refused from setting initialCostRs on create_product");
    const swProdPrev = await callTool(staffWriteTok.accessToken, "create_product", {
      mode: "preview",
      categoryId: sampleCatForStaff.id,
      size: "StaffCleanPrev",
    });
    assert(!swProdPrev.isError && !("initialCost" in ((swProdPrev.parsed as { summary?: Record<string, unknown> })?.summary ?? {})), "Staff without 'costs' sees no initialCost field in create_product preview");
    for (const deniedTool of [
      "create_supplier",
      "create_quotation",
      "create_invoice",
      "create_purchase",
      "create_purchase_order",
      "create_return",
      "create_stock_transfer",
    ]) {
      const r = await callTool(staffWriteTok.accessToken, deniedTool, {});
      assert(r.isError || Boolean(r.rpcError), `Staff without permission refused on ${deniedTool}`);
    }

    // Staff WITH quotations + billMake + returns, but WITHOUT costs: refused custom costRs & confirmShortStock
    await prisma.user.update({
      where: { id: staff.id },
      data: { mcpEnabled: true, active: true, permissions: ["quotations", "billMake", "returns"] },
    });
    const staffCust = await prisma.customer.findFirstOrThrow({ where: { isCashCustomer: false, active: true }, orderBy: { name: "asc" } });
    for (const costTool of ["create_quotation", "create_invoice", "create_return"] as const) {
      const r = await callTool(staffWriteTok.accessToken, costTool, {
        mode: "preview",
        customerId: staffCust.id,
        items: [{ description: "Custom Item", qty: 1, rateRs: 500, costRs: 200 }],
      });
      assert(r.isError, `Staff without 'costs' refused custom costRs on ${costTool}`);
    }
    const swShortDenied = await callTool(staffWriteTok.accessToken, "create_invoice", {
      mode: "preview",
      customerId: staffCust.id,
      items: [{ description: "Custom Item", qty: 1, rateRs: 500 }],
      confirmShortStock: true,
      shortStockReason: "Trying override",
    });
    assert(swShortDenied.isError, "Staff refused confirmShortStock on create_invoice");
    await prisma.user.update({ where: { id: staff.id }, data: originalStaff });

    const sampleCustomer = await prisma.customer.findFirstOrThrow({
      where: { isCashCustomer: false, active: true },
      orderBy: { name: "asc" },
    });
    const sampleSupplier = await prisma.supplier.findFirstOrThrow({ where: { active: true }, orderBy: { name: "asc" } });
    const cashAcct = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "CASH", active: true }, orderBy: { createdAt: "asc" } });
    const bankAcct = await prisma.moneyAccount.findFirstOrThrow({ where: { kind: "BANK", active: true }, orderBy: { createdAt: "asc" } });

    const sampleProduct = await prisma.product.findFirstOrThrow({
      where: { active: true, colors: { none: {} } },
      orderBy: { code: "asc" },
    });
    const origLatestCostPaisa = sampleProduct.latestCostPaisa;
    const origCustProdPrice = await prisma.customerProductPrice.findUnique({
      where: { customerId_productId: { customerId: sampleCustomer.id, productId: sampleProduct.id } },
    });
    const beforeWriteTime = new Date(Date.now() - 1000);
    const runId = crypto.randomBytes(4).toString("hex");
    const initAccounts = await getAccountBalances();
    const initCash = initAccounts.find((a) => a.id === cashAcct.id)!.balancePaisa;
    const initBank = initAccounts.find((a) => a.id === bankAcct.id)!.balancePaisa;
    const initCustBal = (await getCustomerBalances([sampleCustomer.id])).get(sampleCustomer.id) ?? 0;
    const initSupBal = await getSupplierBalance(sampleSupplier.id);
    const initCounts = {
      expense: await prisma.expense.count(),
      payment: await prisma.payment.count(),
      supEntry: await prisma.supplierLedgerEntry.count(),
      cheque: await prisma.cheque.count(),
      moneyMove: await prisma.moneyMovement.count(),
      audit: await prisma.auditLog.count(),
    };

    try {
      // 4a. record_expense + sequential double-call + payload mismatch + concurrent race
      const expArgs = {
        mode: "commit",
        idempotencyKey: `verify-exp-${runId}`,
        category: "Transport",
        amountRs: 1234.5,
        accountId: cashAcct.id,
        note: `MCP verify expense ${runId}`,
      };
      const exp1 = await callTool(ownerWriteTok.accessToken, "record_expense", expArgs);
      assert(!exp1.isError, "record_expense commit succeeds", exp1.rawText);
      assert((exp1.parsed as { idempotentReplay?: boolean })?.idempotentReplay === false, "First expense call is not a replay");
      collectedOutputs.push({ label: "write:record_expense", text: exp1.rawText });
      toolEvidence.push({ tool: "record_expense", args: expArgs, status: exp1.httpStatus, isError: exp1.isError, reply: exp1.parsed });

      // Double call with same key & payload -> executes ONLY ONCE
      const exp2 = await callTool(ownerWriteTok.accessToken, "record_expense", expArgs);
      assert(!exp2.isError, "record_expense double-call returns cached OK", exp2.rawText);
      assert((exp2.parsed as { idempotentReplay?: boolean })?.idempotentReplay === true, "Second expense call is flagged idempotentReplay=true");

      // Reusing same key with different payload -> refused cleanly
      const expMismatch = await callTool(ownerWriteTok.accessToken, "record_expense", { ...expArgs, amountRs: 999 });
      assert(expMismatch.isError, "Reusing idempotencyKey with different arguments is refused");

      const afterExpCash = (await getAccountBalances()).find((a) => a.id === cashAcct.id)!.balancePaisa;
      assert(afterExpCash === initCash - 123450, `Cash dropped by exact 123450 paisa once (${initCash - afterExpCash})`);
      assert((await prisma.expense.count()) === initCounts.expense + 1, "Expense table grew by exactly 1 row after double-call");

      // Concurrent double-call race test (Promise.all)
      const raceArgs = {
        mode: "commit",
        idempotencyKey: `verify-exp-race-${runId}`,
        category: "Transport",
        amountRs: 100,
        accountId: cashAcct.id,
        note: `MCP race ${runId}`,
      };
      const [rA, rB] = await Promise.all([
        callTool(ownerWriteTok.accessToken, "record_expense", raceArgs),
        callTool(ownerWriteTok.accessToken, "record_expense", raceArgs),
      ]);
      const raceOkCount = [!rA.isError, !rB.isError].filter(Boolean).length;
      assert(raceOkCount >= 1, "At least one concurrent double-call succeeds cleanly");
      for (const r of [rA, rB]) {
        assert(!/at\s+\S+\s+\(|PrismaClient|SELECT\s+/i.test(r.rawText), "Concurrent double-call leaks no stack trace or SQL");
      }
      assert((await prisma.expense.count()) === initCounts.expense + 2, "Concurrent double-call wrote exactly 1 Expense row (never 2)");

      // Personal owner drawing + Bank CHEQUE expense + rejected CHEQUE on Cash account
      const cashChequeBad = await callTool(ownerWriteTok.accessToken, "record_expense", {
        mode: "preview",
        category: "Transport",
        amountRs: 50,
        accountId: cashAcct.id,
        payMethod: "CHEQUE",
        chequeNo: "999",
      });
      assert(cashChequeBad.isError, "Non-CASH payMethod on Cash account is refused cleanly");

      const bankExp = await callTool(ownerWriteTok.accessToken, "record_expense", {
        mode: "commit",
        idempotencyKey: `verify-exp-bank-${runId}`,
        personal: true,
        amountRs: 250,
        accountId: bankAcct.id,
        payMethod: "CHEQUE",
        chequeNo: `EXP-${runId}`,
        paidTo: "Owner Test",
        note: `MCP personal drawing ${runId}`,
      });
      assert(!bankExp.isError, "Personal owner drawing via bank CHEQUE succeeds", bankExp.rawText);

      // 4b. record_customer_payment + allocated bill FULL settle + idempotent replay AFTER bill owes Rs 0!
      const openBills = await prisma.invoice.findMany({
        where: { customerId: sampleCustomer.id, status: "ACTIVE" },
        include: {
          items: { select: { qtyMilli: true, ratePaisa: true, isSample: true } },
          payments: PAYMENTS_WITH_CHEQUE,
          allocations: { select: { amountPaisa: true, payment: { select: { amountPaisa: true, reversedAt: true, cheque: { select: { status: true } } } } } },
        },
        orderBy: { date: "asc" },
      });
      let targetBill: { id: string; owingPaisa: number } | null = null;
      for (const b of openBills) {
        const linked = b.allocations.reduce((s, a) => s + (a.payment.reversedAt || a.payment.cheque?.status === "BOUNCED" ? 0 : a.amountPaisa), 0);
        const owing = docTotal(b) - sumPaid(b.payments) - linked;
        if (owing >= 50000) {
          targetBill = { id: b.id, owingPaisa: owing };
          break;
        }
      }
      assert(Boolean(targetBill), "Found an open unpaid bill to test allocated customer payment");
      const allocRs = Number((targetBill!.owingPaisa / 100).toFixed(2));

      const overpayBlocked = await callTool(ownerWriteTok.accessToken, "record_customer_payment", {
        mode: "commit",
        idempotencyKey: `verify-overpay-${runId}`,
        customerId: sampleCustomer.id,
        amountRs: 9999999,
        method: "CASH",
        accountId: cashAcct.id,
      });
      assert(overpayBlocked.isError && /confirmOverpay/i.test(overpayBlocked.rawText), "Overpayment refused without confirmOverpay");
      assert((await prisma.payment.count()) === initCounts.payment, "Refused overpayment wrote 0 Payment rows");

      const cpayArgs = {
        mode: "commit",
        idempotencyKey: `verify-cpay-${runId}`,
        customerId: sampleCustomer.id,
        amountRs: allocRs,
        method: "CASH",
        accountId: cashAcct.id,
        allocations: [{ invoiceId: targetBill!.id, amountRs: allocRs }],
        note: `MCP verify cpay ${runId}`,
      };
      const cpay1 = await callTool(ownerWriteTok.accessToken, "record_customer_payment", cpayArgs);
      assert(!cpay1.isError && (cpay1.parsed as { idempotentReplay?: boolean })?.idempotentReplay === false, "Allocated record_customer_payment commit succeeds", cpay1.rawText);
      collectedOutputs.push({ label: "write:record_customer_payment", text: cpay1.rawText });
      toolEvidence.push({ tool: "record_customer_payment", args: cpayArgs, status: cpay1.httpStatus, isError: cpay1.isError, reply: cpay1.parsed });

      // CRITICAL Finding #1 regression check: retrying full-settlement allocated payment MUST replay cleanly, NOT fail with "only owes Rs 0.00"!
      const cpay2 = await callTool(ownerWriteTok.accessToken, "record_customer_payment", cpayArgs);
      assert(!cpay2.isError && (cpay2.parsed as { idempotentReplay?: boolean })?.idempotentReplay === true, "Allocated record_customer_payment replay succeeds even when bill now owes Rs 0", cpay2.rawText);

      const afterCustBal = (await getCustomerBalances([sampleCustomer.id])).get(sampleCustomer.id) ?? 0;
      assert(afterCustBal === initCustBal - targetBill!.owingPaisa, `Customer balance dropped by exact ${targetBill!.owingPaisa} paisa`);
      assert((await prisma.payment.count()) === initCounts.payment + 1, "Payment table grew by exactly 1 row after allocated double-call");

      // Customer payment by CHEQUE + confirmOverpay: true
      const cpayChq = await callTool(ownerWriteTok.accessToken, "record_customer_payment", {
        mode: "commit",
        idempotencyKey: `verify-cpay-chq-${runId}`,
        customerId: sampleCustomer.id,
        amountRs: 100,
        method: "CHEQUE",
        chequeNumber: `CPCHQ-${runId}`,
        chequeBank: "UBL",
        confirmOverpay: true,
        note: `MCP cheque payment ${runId}`,
      });
      assert(!cpayChq.isError, "Customer payment via CHEQUE with confirmOverpay succeeds", cpayChq.rawText);

      // 4c. record_supplier_payment with full credit purchase allocation + idempotent replay AFTER purchase owes Rs 0!
      const openPurchases = await prisma.purchase.findMany({
        where: { supplierId: sampleSupplier.id, status: "ACTIVE", onCredit: true },
        include: {
          ledgerEntries: { where: { direction: "CHARGE" }, select: { amountPaisa: true } },
          supplierPaid: { select: { amountPaisa: true } },
        },
        orderBy: { date: "asc" },
      });
      let targetPur: { id: string; owingPaisa: number } | null = null;
      for (const p of openPurchases) {
        const owing = p.ledgerEntries.reduce((s, e) => s + e.amountPaisa, 0) - p.supplierPaid.reduce((s, a) => s + a.amountPaisa, 0);
        if (owing > 0) {
          targetPur = { id: p.id, owingPaisa: owing };
          break;
        }
      }
      assert(Boolean(targetPur), "Found an open credit purchase to test allocated supplier payment");
      const supAllocRs = Number((targetPur!.owingPaisa / 100).toFixed(2));

      const spayArgs = {
        mode: "commit",
        idempotencyKey: `verify-spay-${runId}`,
        supplierId: sampleSupplier.id,
        amountRs: supAllocRs,
        method: "BANK",
        accountId: bankAcct.id,
        allocations: [{ purchaseId: targetPur!.id, amountRs: supAllocRs }],
        // The sample supplier was also paid sums on no purchase, so this is more than is owed.
        confirmOverpay: true,
        note: `MCP verify spay ${runId}`,
      };
      const spay1 = await callTool(ownerWriteTok.accessToken, "record_supplier_payment", spayArgs);
      assert(!spay1.isError && (spay1.parsed as { idempotentReplay?: boolean })?.idempotentReplay === false, "Allocated record_supplier_payment commit succeeds", spay1.rawText);
      collectedOutputs.push({ label: "write:record_supplier_payment", text: spay1.rawText });
      toolEvidence.push({ tool: "record_supplier_payment", args: spayArgs, status: spay1.httpStatus, isError: spay1.isError, reply: spay1.parsed });

      // CRITICAL Finding #1 regression check on supplier payment replay
      const spay2 = await callTool(ownerWriteTok.accessToken, "record_supplier_payment", spayArgs);
      assert(!spay2.isError && (spay2.parsed as { idempotentReplay?: boolean })?.idempotentReplay === true, "Allocated record_supplier_payment replay succeeds even when purchase now owes Rs 0", spay2.rawText);

      const afterSupBal = await getSupplierBalance(sampleSupplier.id);
      const afterBank = (await getAccountBalances()).find((a) => a.id === bankAcct.id)!.balancePaisa;
      assert(afterSupBal === initSupBal - targetPur!.owingPaisa, `Supplier payable dropped by exact ${targetPur!.owingPaisa} paisa`);
      assert(afterBank === initBank - 25000 - targetPur!.owingPaisa, `Bank balance dropped by exact drawing + supplier payment`);
      assert((await prisma.supplierLedgerEntry.count()) === initCounts.supEntry + 1, "SupplierLedgerEntry grew by exactly 1 row");

      // 4d. record_cheque + double-call
      const chqArgs = {
        mode: "commit",
        idempotencyKey: `verify-chq-${runId}`,
        number: `CHQ-${runId}`,
        bank: "HBL",
        amountRs: 2500,
        chequeDate: "2026-12-25",
        direction: "RECEIVED",
        partyName: `Not a customer ${runId}`, // a customer's cheque is refused: it is their payment
      };
      const chq1 = await callTool(ownerWriteTok.accessToken, "record_cheque", chqArgs);
      assert(!chq1.isError && (chq1.parsed as { idempotentReplay?: boolean })?.idempotentReplay === false, "record_cheque commit succeeds", chq1.rawText);
      collectedOutputs.push({ label: "write:record_cheque", text: chq1.rawText });
      toolEvidence.push({ tool: "record_cheque", args: chqArgs, status: chq1.httpStatus, isError: chq1.isError, reply: chq1.parsed });

      const chq2 = await callTool(ownerWriteTok.accessToken, "record_cheque", chqArgs);
      assert(!chq2.isError && (chq2.parsed as { idempotentReplay?: boolean })?.idempotentReplay === true, "record_cheque double-call replays without duplicate");
      assert((await prisma.cheque.count()) === initCounts.cheque + 2, "Cheque table grew by exactly 2 rows total (1 from CHEQUE payment + 1 from record_cheque, never 3)");

      // Audit logs written by BOTH existing Server Actions AND [MCP] wrapper
      const newAudits = await prisma.auditLog.findMany({ where: { createdAt: { gte: beforeWriteTime } } });
      assert(newAudits.some((a) => a.action === "PAYMENT_CREATE"), "Server Action wrote PAYMENT_CREATE audit log");
      assert(newAudits.some((a) => a.action === "SUPPLIER_PAYMENT"), "Server Action wrote SUPPLIER_PAYMENT audit log");
      assert(newAudits.filter((a) => a.summary.startsWith("[MCP]")).length >= 4, "All 4 Phase 2A MCP writes logged [MCP] audit entries");

      // ── Phase 2B: Catalog, Quotation, Invoice, PO, Purchase, Return, Stock Transfer ──
      const sampleCat = await prisma.category.findFirstOrThrow({ orderBy: { name: "asc" } });
      const locs = await prisma.location.findMany({ orderBy: { name: "asc" } });
      const shopLoc = locs.find((l) => l.id === "loc_shop") ?? locs[0];
      const otherLoc = locs.find((l) => l.id !== shopLoc.id);
      const initProdStock = (await getStockMap([sampleProduct.id])).get(sampleProduct.id) ?? 0;

      // 4e. create_customer + double-call
      const newCustArgs = {
        mode: "commit",
        idempotencyKey: `verify-newcust-${runId}`,
        name: `MCP Test Cust ${runId}`,
        phone: "0300-5550199",
        creditLimitRs: 50000,
      };
      const nc1 = await callTool(ownerWriteTok.accessToken, "create_customer", newCustArgs);
      assert(!nc1.isError && (nc1.parsed as { idempotentReplay?: boolean })?.idempotentReplay === false, "create_customer commit succeeds", nc1.rawText);
      collectedOutputs.push({ label: "write:create_customer", text: nc1.rawText });
      toolEvidence.push({ tool: "create_customer", args: newCustArgs, status: nc1.httpStatus, isError: nc1.isError, reply: nc1.parsed });
      const nc2 = await callTool(ownerWriteTok.accessToken, "create_customer", newCustArgs);
      assert(!nc2.isError && (nc2.parsed as { idempotentReplay?: boolean })?.idempotentReplay === true, "create_customer double-call replays cleanly");
      assert((await prisma.customer.count({ where: { name: `MCP Test Cust ${runId}` } })) === 1, "create_customer wrote exactly 1 row");

      // 4f. create_supplier + double-call
      const newSupArgs = {
        mode: "commit",
        idempotencyKey: `verify-newsup-${runId}`,
        name: `MCP Test Sup ${runId}`,
        phone: "0300-5550200",
        notes: "Phase 2B test",
      };
      const ns1 = await callTool(ownerWriteTok.accessToken, "create_supplier", newSupArgs);
      assert(!ns1.isError && (ns1.parsed as { idempotentReplay?: boolean })?.idempotentReplay === false, "create_supplier commit succeeds", ns1.rawText);
      collectedOutputs.push({ label: "write:create_supplier", text: ns1.rawText });
      toolEvidence.push({ tool: "create_supplier", args: newSupArgs, status: ns1.httpStatus, isError: ns1.isError, reply: ns1.parsed });
      const ns2 = await callTool(ownerWriteTok.accessToken, "create_supplier", newSupArgs);
      assert(!ns2.isError && (ns2.parsed as { idempotentReplay?: boolean })?.idempotentReplay === true, "create_supplier double-call replays cleanly");
      assert((await prisma.supplier.count({ where: { name: `MCP Test Sup ${runId}` } })) === 1, "create_supplier wrote exactly 1 row");

      // 4g. create_product + double-call (fast-path replay must succeed even though twin now exists!)
      const newProdArgs = {
        mode: "commit",
        idempotencyKey: `verify-newprod-${runId}`,
        categoryId: sampleCat.id,
        size: `Sz-${runId}`,
        variant: `Var-${runId}`,
        minStock: 10,
        initialCostRs: 120,
      };
      const np1 = await callTool(ownerWriteTok.accessToken, "create_product", newProdArgs);
      assert(!np1.isError && (np1.parsed as { idempotentReplay?: boolean })?.idempotentReplay === false, "create_product commit succeeds", np1.rawText);
      collectedOutputs.push({ label: "write:create_product", text: np1.rawText });
      toolEvidence.push({ tool: "create_product", args: newProdArgs, status: np1.httpStatus, isError: np1.isError, reply: np1.parsed });
      const np2 = await callTool(ownerWriteTok.accessToken, "create_product", newProdArgs);
      assert(!np2.isError && (np2.parsed as { idempotentReplay?: boolean })?.idempotentReplay === true, "create_product double-call replays cleanly despite twin", np2.rawText);
      assert((await prisma.product.count({ where: { variant: `Var-${runId}` } })) === 1, "create_product wrote exactly 1 row");

      // 4h. create_quotation + double-call
      const qArgs = {
        mode: "commit",
        idempotencyKey: `verify-quote-${runId}`,
        customerId: sampleCustomer.id,
        discountRs: 50,
        notes: `MCP quote ${runId}`,
        items: [{ productId: sampleProduct.id, qty: 2, rateRs: 500 }],
      };
      const q1 = await callTool(ownerWriteTok.accessToken, "create_quotation", qArgs);
      assert(!q1.isError && (q1.parsed as { idempotentReplay?: boolean })?.idempotentReplay === false, "create_quotation commit succeeds", q1.rawText);
      collectedOutputs.push({ label: "write:create_quotation", text: q1.rawText });
      toolEvidence.push({ tool: "create_quotation", args: qArgs, status: q1.httpStatus, isError: q1.isError, reply: q1.parsed });
      const q2 = await callTool(ownerWriteTok.accessToken, "create_quotation", qArgs);
      assert(!q2.isError && (q2.parsed as { idempotentReplay?: boolean })?.idempotentReplay === true, "create_quotation double-call replays cleanly");
      const createdQuoteId = (q1.parsed as { quotationId: string }).quotationId;

      // 4i. create_invoice (converting quotation + stock + custom + discount + split Cash & Cheque payments) + double-call
      const invArgs = {
        mode: "commit",
        idempotencyKey: `verify-inv-${runId}`,
        customerId: sampleCustomer.id,
        locationId: shopLoc.id,
        quotationId: createdQuoteId,
        discountRs: 100,
        notes: `MCP inv ${runId}`,
        items: [
          { productId: sampleProduct.id, qty: 3, rateRs: 500 },
          { description: `Outside item ${runId}`, qty: 1, rateRs: 400 },
        ],
        payments: [
          { method: "CASH", amountRs: 800, accountId: cashAcct.id },
          { method: "CHEQUE", amountRs: 200, chequeNumber: `INVCHQ-${runId}`, chequeBank: "MCB" },
        ],
      };
      const inv1 = await callTool(ownerWriteTok.accessToken, "create_invoice", invArgs);
      assert(!inv1.isError && (inv1.parsed as { idempotentReplay?: boolean })?.idempotentReplay === false, "create_invoice commit succeeds", inv1.rawText);
      assert(Array.isArray((inv1.parsed as { summary?: { payments?: unknown[] } })?.summary?.payments) && (inv1.parsed as { summary: { payments: unknown[] } }).summary.payments.length === 2, "create_invoice summary includes resolved payments");
      collectedOutputs.push({ label: "write:create_invoice", text: inv1.rawText });
      toolEvidence.push({ tool: "create_invoice", args: invArgs, status: inv1.httpStatus, isError: inv1.isError, reply: inv1.parsed });
      // Replay MUST succeed even though quotationId is now ACCEPTED!
      const inv2 = await callTool(ownerWriteTok.accessToken, "create_invoice", invArgs);
      assert(!inv2.isError && (inv2.parsed as { idempotentReplay?: boolean })?.idempotentReplay === true, "create_invoice double-call replays cleanly even after quotation ACCEPTED", inv2.rawText);
      const quoteAfter = await prisma.quotation.findUniqueOrThrow({ where: { id: createdQuoteId }, select: { status: true } });
      assert(quoteAfter.status === "ACCEPTED", "Quotation marked ACCEPTED by createInvoice Server Action");
      const stockAfterInv = (await getStockMap([sampleProduct.id])).get(sampleProduct.id) ?? 0;
      assert(stockAfterInv === initProdStock - 3000, `Stock dropped by exact 3000 milli after invoice (${initProdStock - stockAfterInv})`);
      const createdInvoiceId = (inv1.parsed as { invoiceId: string }).invoiceId;

      // Walk-in Cash Sale regression test (High #1): unpaid refused, paid-in-full succeeds!
      const cashCust = await prisma.customer.findFirst({ where: { isCashCustomer: true, active: true } });
      if (cashCust) {
        const cashUnpaid = await callTool(ownerWriteTok.accessToken, "create_invoice", {
          mode: "preview",
          customerId: cashCust.id,
          items: [{ description: "Walk-in item", qty: 1, rateRs: 300 }],
          payments: [{ method: "CASH", amountRs: 100 }],
        });
        assert(cashUnpaid.isError, "Unpaid/partial walk-in Cash Sale is refused cleanly");
        const cashPaid = await callTool(ownerWriteTok.accessToken, "create_invoice", {
          mode: "commit",
          idempotencyKey: `verify-cashsale-${runId}`,
          customerId: cashCust.id,
          notes: `MCP cashsale ${runId}`,
          items: [{ description: "Walk-in item", qty: 1, rateRs: 300 }],
          payments: [{ method: "CASH", amountRs: 300, accountId: cashAcct.id }],
        });
        assert(!cashPaid.isError, "Paid-in-full walk-in Cash Sale commits cleanly", cashPaid.rawText);
      }

      // 4j. create_purchase_order + double-call
      const poArgs = {
        mode: "commit",
        idempotencyKey: `verify-po-${runId}`,
        supplierId: sampleSupplier.id,
        vendorName: sampleSupplier.name,
        notes: `MCP PO ${runId}`,
        lines: [{ description: sampleProduct.name, productId: sampleProduct.id, unit: "pcs", qty: 5, rateRs: 100 }],
      };
      const po1 = await callTool(ownerWriteTok.accessToken, "create_purchase_order", poArgs);
      assert(!po1.isError && (po1.parsed as { idempotentReplay?: boolean })?.idempotentReplay === false, "create_purchase_order commit succeeds", po1.rawText);
      collectedOutputs.push({ label: "write:create_purchase_order", text: po1.rawText });
      toolEvidence.push({ tool: "create_purchase_order", args: poArgs, status: po1.httpStatus, isError: po1.isError, reply: po1.parsed });
      const po2 = await callTool(ownerWriteTok.accessToken, "create_purchase_order", poArgs);
      assert(!po2.isError && (po2.parsed as { idempotentReplay?: boolean })?.idempotentReplay === true, "create_purchase_order double-call replays cleanly");
      const createdPoId = (po1.parsed as { purchaseOrderId: string }).purchaseOrderId;

      // 4k. create_purchase (receiving that PO on credit + freight) + double-call replay even after PO is RECEIVED!
      const purArgs = {
        mode: "commit",
        idempotencyKey: `verify-pur-${runId}`,
        supplierId: sampleSupplier.id,
        paidBy: "CREDIT",
        purchaseOrderId: createdPoId,
        isImport: true,
        freightRs: 100,
        locationId: shopLoc.id,
        notes: `MCP pur ${runId}`,
        items: [{ productId: sampleProduct.id, qty: 5, unitCostRs: 100 }],
      };
      const pur1 = await callTool(ownerWriteTok.accessToken, "create_purchase", purArgs);
      assert(!pur1.isError && (pur1.parsed as { idempotentReplay?: boolean })?.idempotentReplay === false, "create_purchase (PO receive) commit succeeds", pur1.rawText);
      collectedOutputs.push({ label: "write:create_purchase", text: pur1.rawText });
      toolEvidence.push({ tool: "create_purchase", args: purArgs, status: pur1.httpStatus, isError: pur1.isError, reply: pur1.parsed });
      const pur2 = await callTool(ownerWriteTok.accessToken, "create_purchase", purArgs);
      assert(!pur2.isError && (pur2.parsed as { idempotentReplay?: boolean })?.idempotentReplay === true, "create_purchase double-call replays cleanly even after PO is RECEIVED", pur2.rawText);
      const stockAfterPur = (await getStockMap([sampleProduct.id])).get(sampleProduct.id) ?? 0;
      assert(stockAfterPur === stockAfterInv + 5000, `Stock rose by exact 5000 milli after purchase (${stockAfterPur - stockAfterInv})`);
      const poAfter = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: createdPoId }, select: { status: true } });
      assert(poAfter.status === "RECEIVED", "Purchase order marked RECEIVED by createPurchase Server Action");

      // Re-receiving an already-RECEIVED PO with a new key is refused cleanly
      const poAgain = await callTool(ownerWriteTok.accessToken, "create_purchase", {
        mode: "preview",
        supplierId: sampleSupplier.id,
        paidBy: "CREDIT",
        purchaseOrderId: createdPoId,
        items: [{ productId: sampleProduct.id, qty: 1, unitCostRs: 100 }],
      });
      assert(poAgain.isError, "Already-RECEIVED PO is refused on new create_purchase");

      // Cash purchase with landed extras + noStock=true: Cash drops by goods+extras, stock unchanged!
      const cashBeforeCashPur = (await getAccountBalances()).find((a) => a.id === cashAcct.id)!.balancePaisa;
      const cashPur = await callTool(ownerWriteTok.accessToken, "create_purchase", {
        mode: "commit",
        idempotencyKey: `verify-cashpur-${runId}`,
        supplierId: sampleSupplier.id,
        paidBy: "CASH",
        paidFromAccountId: cashAcct.id,
        freightRs: 75,
        noStock: true,
        notes: `MCP cashpur ${runId}`,
        items: [{ productId: sampleProduct.id, qty: 2, unitCostRs: 100 }],
      });
      assert(!cashPur.isError, "CASH + freight + noStock purchase commits cleanly", cashPur.rawText);
      const cashPurSummary = (cashPur.parsed as { summary?: { cashBankOutflow?: { paisa: number } } })?.summary;
      assert(cashPurSummary?.cashBankOutflow?.paisa === 27500, "create_purchase summary shows goods+extras cashBankOutflow (27500 paisa)");
      const cashAfterCashPur = (await getAccountBalances()).find((a) => a.id === cashAcct.id)!.balancePaisa;
      assert(cashAfterCashPur === cashBeforeCashPur - 27500, `Cash dropped by exact goods+freight (27500 paisa, got ${cashBeforeCashPur - cashAfterCashPur})`);
      assert(((await getStockMap([sampleProduct.id])).get(sampleProduct.id) ?? 0) === stockAfterPur, "noStock=true purchase leaves stock unchanged");

      // 4l. create_return (CREDIT_TO_ACCOUNT + double-call) + CASH_REFUND
      const retArgs = {
        mode: "commit",
        idempotencyKey: `verify-ret-${runId}`,
        customerId: sampleCustomer.id,
        invoiceId: createdInvoiceId,
        refundMethod: "CREDIT_TO_ACCOUNT",
        locationId: shopLoc.id,
        reason: `MCP return ${runId}`,
        items: [{ productId: sampleProduct.id, qty: 1, rateRs: 500 }],
      };
      const ret1 = await callTool(ownerWriteTok.accessToken, "create_return", retArgs);
      assert(!ret1.isError && (ret1.parsed as { idempotentReplay?: boolean })?.idempotentReplay === false, "create_return commit succeeds", ret1.rawText);
      collectedOutputs.push({ label: "write:create_return", text: ret1.rawText });
      toolEvidence.push({ tool: "create_return", args: retArgs, status: ret1.httpStatus, isError: ret1.isError, reply: ret1.parsed });
      const ret2 = await callTool(ownerWriteTok.accessToken, "create_return", retArgs);
      assert(!ret2.isError && (ret2.parsed as { idempotentReplay?: boolean })?.idempotentReplay === true, "create_return double-call replays cleanly");
      const stockAfterRet = (await getStockMap([sampleProduct.id])).get(sampleProduct.id) ?? 0;
      assert(stockAfterRet === stockAfterPur + 1000, `Stock rose by exact 1000 milli after return (${stockAfterRet - stockAfterPur})`);

      const cashBeforeCashRet = (await getAccountBalances()).find((a) => a.id === cashAcct.id)!.balancePaisa;
      const cashRet = await callTool(ownerWriteTok.accessToken, "create_return", {
        mode: "commit",
        idempotencyKey: `verify-cashret-${runId}`,
        customerId: sampleCustomer.id,
        refundMethod: "CASH_REFUND",
        locationId: shopLoc.id,
        reason: `MCP cashret ${runId}`,
        items: [{ description: `Custom returned item ${runId}`, qty: 1, rateRs: 250 }],
      });
      assert(!cashRet.isError, "CASH_REFUND return commits cleanly", cashRet.rawText);
      assert(Boolean((cashRet.parsed as { summary?: { refundAccount?: { id: string } } })?.summary?.refundAccount?.id), "CASH_REFUND summary includes refundAccount");
      const cashAfterCashRet = (await getAccountBalances()).find((a) => a.id === cashAcct.id)!.balancePaisa;
      assert(cashAfterCashRet === cashBeforeCashRet - 25000, `Cash dropped by exact 25000 paisa on CASH_REFUND`);

      // 4m. create_stock_transfer + double-call (check BOTH per-location delta AND total stock unchanged!)
      if (otherLoc) {
        const locBefore = await getLocationStockMap([sampleProduct.id]);
        const fromBefore = locBefore.get(locStockKey(sampleProduct.id, null, shopLoc.id)) ?? 0;
        const toBefore = locBefore.get(locStockKey(sampleProduct.id, null, otherLoc.id)) ?? 0;
        const trArgs = {
          mode: "commit",
          idempotencyKey: `verify-tr-${runId}`,
          fromLocationId: shopLoc.id,
          toLocationId: otherLoc.id,
          note: `MCP transfer ${runId}`,
          items: [{ productId: sampleProduct.id, qty: 2 }],
        };
        const tr1 = await callTool(ownerWriteTok.accessToken, "create_stock_transfer", trArgs);
        assert(!tr1.isError && (tr1.parsed as { idempotentReplay?: boolean })?.idempotentReplay === false, "create_stock_transfer commit succeeds", tr1.rawText);
        collectedOutputs.push({ label: "write:create_stock_transfer", text: tr1.rawText });
        toolEvidence.push({ tool: "create_stock_transfer", args: trArgs, status: tr1.httpStatus, isError: tr1.isError, reply: tr1.parsed });
        const tr2 = await callTool(ownerWriteTok.accessToken, "create_stock_transfer", trArgs);
        assert(!tr2.isError && (tr2.parsed as { idempotentReplay?: boolean })?.idempotentReplay === true, "create_stock_transfer double-call replays cleanly");
        const locAfter = await getLocationStockMap([sampleProduct.id]);
        const fromAfter = locAfter.get(locStockKey(sampleProduct.id, null, shopLoc.id)) ?? 0;
        const toAfter = locAfter.get(locStockKey(sampleProduct.id, null, otherLoc.id)) ?? 0;
        assert(fromAfter === fromBefore - 2000 && toAfter === toBefore + 2000, `Per-location stock shifted by exact 2000 milli (from ${fromBefore}->${fromAfter}, to ${toBefore}->${toAfter})`);
        const stockAfterTr = (await getStockMap([sampleProduct.id])).get(sampleProduct.id) ?? 0;
        assert(stockAfterTr === stockAfterRet, "Total stock unchanged after location transfer");

        // Transfer exceeding available stock at source refused cleanly
        const trTooMuch = await callTool(ownerWriteTok.accessToken, "create_stock_transfer", {
          mode: "preview",
          fromLocationId: shopLoc.id,
          toLocationId: otherLoc.id,
          items: [{ productId: sampleProduct.id, qty: 999999 }],
        });
        assert(trTooMuch.isError, "Transfer exceeding available source stock refused cleanly");
      }

      // Colored product colorId enforcement on create_invoice & create_purchase
      const coloredProd = await prisma.product.findFirst({ where: { active: true, colors: { some: {} } } });
      if (coloredProd) {
        const invNoColor = await callTool(ownerWriteTok.accessToken, "create_invoice", {
          mode: "preview",
          customerId: sampleCustomer.id,
          items: [{ productId: coloredProd.id, qty: 1, rateRs: 500 }],
        });
        assert(invNoColor.isError, "Colored product without colorId refused on create_invoice");
        const purNoColor = await callTool(ownerWriteTok.accessToken, "create_purchase", {
          mode: "preview",
          supplierId: sampleSupplier.id,
          paidBy: "CREDIT",
          items: [{ productId: coloredProd.id, qty: 1, unitCostRs: 100 }],
        });
        assert(purNoColor.isError, "Colored product without colorId refused on create_purchase");

        // Partial update via edit_product MUST preserve existing colors when colorIds is omitted!
        const beforeColorCount = await prisma.productColor.count({ where: { productId: coloredProd.id } });
        const editKeepColors = await callTool(ownerWriteTok.accessToken, "edit_product", {
          productId: coloredProd.id,
          minStock: coloredProd.minStockMilli / 1000,
        });
        assert(!editKeepColors.isError, "edit_product omitting colorIds succeeds without wiping colors", editKeepColors.rawText);
        const afterColorCount = await prisma.productColor.count({ where: { productId: coloredProd.id } });
        assert(afterColorCount === beforeColorCount, "edit_product preserves existing product colors when colorIds omitted");
        // Nothing was asked to change, so every field on the product must read the same.
        const afterProd = await prisma.product.findUniqueOrThrow({ where: { id: coloredProd.id } });
        const changed = (["name", "categoryId", "brandId", "model", "size", "variant", "specification", "minStockMilli", "latestCostPaisa"] as const).filter(
          (f) => (afterProd[f] ?? "") !== (coloredProd[f] ?? "")
        );
        assert(changed.length === 0, "edit_product leaves every omitted field (category and cost included) unchanged", changed.join(", "));
      }

      // 4n. Full-flow Batch 1/3 + void_invoice + preview-card HMAC + 24h Undo + double-undo race!
      // Preview-card HMAC verification & tampering check
      const signedUrl = buildPreviewUrl(BASE_URL, {
        kind: "INVOICE",
        title: "Test Invoice",
        fields: [{ label: "Method", value: "CASH" }],
        mode: "preview",
      });
      const parsedPreviewUrl = new URL(signedUrl);
      const pParam = parsedPreviewUrl.searchParams.get("p") ?? "";
      const sParam = parsedPreviewUrl.searchParams.get("s") ?? "";
      assert(verifyPreviewToken(pParam, sParam) !== null, "preview-card HMAC token verifies cleanly");
      assert(verifyPreviewToken(pParam, sParam + "tamper") === null, "preview-card rejects tampered HMAC signature");

      // Cash <-> Bank transfer
      const trMoney1 = await callTool(ownerWriteTok.accessToken, "cash_bank_transfer", {
        mode: "commit",
        idempotencyKey: `verify-cbtr-${runId}`,
        fromAccountId: cashAcct.id,
        toAccountId: bankAcct.id,
        amountRs: 100,
      });
      assert(!trMoney1.isError, "cash_bank_transfer commits cleanly", trMoney1.rawText);

      // Adjust stock (+2 then -2)
      const adj1 = await callTool(ownerWriteTok.accessToken, "adjust_stock", {
        mode: "commit",
        idempotencyKey: `verify-adj-${runId}`,
        productId: sampleProduct.id,
        locationId: shopLoc.id,
        kind: "ADJUST",
        qty: 2,
        reason: `MCP adjust ${runId}`,
      });
      assert(!adj1.isError, "adjust_stock commits cleanly", adj1.rawText);

      // Clear the standalone cheque CHQ-${runId} via set_cheque_status
      const chqRow = await prisma.cheque.findFirstOrThrow({ where: { number: `CHQ-${runId}` } });
      const chqClear = await callTool(ownerWriteTok.accessToken, "set_cheque_status", {
        mode: "commit",
        idempotencyKey: `verify-chqclr-${runId}`,
        chequeId: chqRow.id,
        status: "CLEARED",
        accountId: bankAcct.id,
      });
      assert(!chqClear.isError, "set_cheque_status CLEARED commits cleanly", chqClear.rawText);

      // Void an MCP-created invoice via void_invoice (with preview + replay)
      const voidInvPreview = await callTool(ownerWriteTok.accessToken, "void_invoice", {
        mode: "preview",
        invoiceId: createdInvoiceId,
        reason: `MCP void ${runId}`,
      });
      // createdInvoiceId has a return (ret1), so voidBlocker MUST refuse even in preview!
      assert(voidInvPreview.isError, "void_invoice preview refuses bill that has a return (voidBlocker)");
      assert(voidInvPreview.rawText.includes("against it"), "void_invoice preview says the return is the reason", voidInvPreview.rawText);

      // Make a clean standalone invoice and void it via void_invoice!
      const cleanInv = await callTool(ownerWriteTok.accessToken, "create_invoice", {
        mode: "commit",
        idempotencyKey: `verify-cleaninv-${runId}`,
        customerId: sampleCustomer.id,
        locationId: shopLoc.id,
        notes: `MCP cleaninv ${runId}`,
        items: [{ description: `Voidable item ${runId}`, qty: 1, rateRs: 200 }],
      });
      assert(!cleanInv.isError, "Standalone clean invoice created for void_invoice test", cleanInv.rawText);
      const cleanInvId = (cleanInv.parsed as { invoiceId: string }).invoiceId;
      const voidCleanPrev = await callTool(ownerWriteTok.accessToken, "void_invoice", {
        mode: "preview",
        invoiceId: cleanInvId,
        reason: `MCP void ${runId}`,
      });
      assert(!voidCleanPrev.isError && Boolean((voidCleanPrev.parsed as { verificationUrl?: string }).verificationUrl), "void_invoice preview returns verificationUrl");
      // Purchase and expense void previews: offered while the void would go through, refused when it would not.
      const voidPur = await prisma.purchase.findFirstOrThrow({ where: { notes: `MCP pur ${runId}`, status: "ACTIVE" } });
      const voidExp = await prisma.expense.findFirstOrThrow({ where: { note: `MCP verify expense ${runId}`, voidedAt: null } });
      const previewVoidPur = () =>
        callTool(ownerWriteTok.accessToken, "void_purchase", { mode: "preview", purchaseId: voidPur.id, reason: `MCP void ${runId}` });
      const previewVoidExp = () =>
        callTool(ownerWriteTok.accessToken, "void_expense", { mode: "preview", expenseId: voidExp.id, reason: `MCP void ${runId}` });
      const purOpen = await previewVoidPur();
      assert(!purOpen.isError, "void_purchase preview offered while its stock is still here", purOpen.rawText);
      const expOpen = await previewVoidExp();
      assert(!expOpen.isError, "void_expense preview offered in an open period", expOpen.rawText);
      // Take all of that product out of the shop, as if sold, then put it back.
      const heldInShop = await prisma.stockMovement.aggregate({
        where: { productId: sampleProduct.id, colorId: null, locationId: shopLoc.id },
        _sum: { qtyMilli: true },
      });
      const soldOut = await prisma.stockMovement.create({
        data: { productId: sampleProduct.id, type: "ADJUST", qtyMilli: -(heldInShop._sum.qtyMilli ?? 0), locationId: shopLoc.id, reason: `MCP sold out ${runId}` },
      });
      try {
        const purSold = await previewVoidPur();
        assert(purSold.isError && purSold.rawText.includes("already sold"), "void_purchase preview refuses when the stock is already sold", purSold.rawText);
      } finally {
        await prisma.stockMovement.delete({ where: { id: soldOut.id } });
      }
      // The same documents, with the books closed past their date: each preview must refuse as the void would.
      const booksBefore = await prisma.businessSettings.findUnique({ where: { id: "default" }, select: { booksClosedThrough: true } });
      try {
        const through = new Date(Date.now() + 86_400_000);
        await prisma.businessSettings.upsert({ where: { id: "default" }, create: { id: "default", booksClosedThrough: through }, update: { booksClosedThrough: through } });
        const voidClosedPrev = await callTool(ownerWriteTok.accessToken, "void_invoice", {
          mode: "preview",
          invoiceId: cleanInvId,
          reason: `MCP void ${runId}`,
        });
        assert(voidClosedPrev.isError && voidClosedPrev.rawText.includes("books are closed"), "void_invoice preview refuses a bill in a closed period", voidClosedPrev.rawText);
        const purClosed = await previewVoidPur();
        assert(purClosed.isError && purClosed.rawText.includes("books are closed"), "void_purchase preview refuses a purchase in a closed period", purClosed.rawText);
        const expClosed = await previewVoidExp();
        assert(expClosed.isError && expClosed.rawText.includes("books are closed"), "void_expense preview refuses an expense in a closed period", expClosed.rawText);
      } finally {
        if (booksBefore) {
          await prisma.businessSettings.update({ where: { id: "default" }, data: { booksClosedThrough: booksBefore.booksClosedThrough } });
        } else {
          await prisma.businessSettings.delete({ where: { id: "default" } });
        }
      }
      const voidClean1 = await callTool(ownerWriteTok.accessToken, "void_invoice", {
        mode: "commit",
        idempotencyKey: `verify-voidclean-${runId}`,
        invoiceId: cleanInvId,
        reason: `MCP void ${runId}`,
      });
      assert(!voidClean1.isError && (voidClean1.parsed as { status?: string }).status === "VOIDED", "void_invoice commit succeeds", voidClean1.rawText);
      const voidClean2 = await callTool(ownerWriteTok.accessToken, "void_invoice", {
        mode: "commit",
        idempotencyKey: `verify-voidclean-${runId}`,
        invoiceId: cleanInvId,
        reason: `MCP void ${runId}`,
      });
      assert(!voidClean2.isError && (voidClean2.parsed as { idempotentReplay?: boolean }).idempotentReplay === true, "void_invoice double-call replays cleanly");

      // Single-action 24h Undo + concurrent double-undo race check on a fresh quotation!
      const qUndoTarget = await callTool(ownerWriteTok.accessToken, "create_quotation", {
        mode: "commit",
        idempotencyKey: `verify-quote-undo-${runId}`,
        customerId: sampleCustomer.id,
        notes: `MCP undo quote ${runId}`,
        items: [{ description: "Undo test item", qty: 1, rateRs: 100 }],
      });
      assert(!qUndoTarget.isError, "Quotation created for 24h undo test");
      const qIdempRow = await prisma.mcpIdempotency.findUniqueOrThrow({
        where: { userId_toolName_key: { userId: owner.id, toolName: "create_quotation", key: `verify-quote-undo-${runId}` } },
      });
      const undoActor = {
        id: owner.id,
        username: owner.username,
        name: owner.name,
        role: owner.role,
        access: { role: owner.role, permissions: [] },
        scope: "mcp:read mcp:write",
      };
      const [uA, uB] = await Promise.all([
        runWithMcpActor(undoActor, () => undoMcpAction(qIdempRow.id, { id: owner.id, username: owner.username })),
        runWithMcpActor(undoActor, () => undoMcpAction(qIdempRow.id, { id: owner.id, username: owner.username })),
      ]);
      assert([uA.ok, uB.ok].filter(Boolean).length === 1, "Concurrent double-undo succeeds AT MOST ONCE");

      // Unauthenticated /ai-activity & /ai-activity/preview MUST redirect to /login
      const aiActUnauth = await fetch(`${BASE_URL}/ai-activity`, { redirect: "manual" });
      assert(aiActUnauth.status >= 300 && aiActUnauth.status < 400, "Unauthenticated /ai-activity redirects to login");
      const aiPrevUnauth = await fetch(`${BASE_URL}/ai-activity/preview?p=${encodeURIComponent(pParam)}&s=${encodeURIComponent(sParam)}`, { redirect: "manual" });
      assert(aiPrevUnauth.status >= 300 && aiPrevUnauth.status < 400, "Unauthenticated /ai-activity/preview redirects to login");

      // Full-day Undo (undoAllMcpActionsInRange) skips non-undoable rows like InvoiceVoid/ChequeStatus cleanly
      const dayUndoRes = await runWithMcpActor(undoActor, () =>
        undoAllMcpActionsInRange(beforeWriteTime, new Date(Date.now() + 60_000), {
          id: owner.id,
          username: owner.username,
        })
      );
      assert(dayUndoRes.undoneCount >= 1, `Full-day undo reversed ${dayUndoRes.undoneCount} AI actions newest-first`);
    } finally {
      // Restore scratch DB to exact pre-test state (Phase 2A + Phase 2B test records)
      await prisma.stockMovement.deleteMany({ where: { createdAt: { gte: beforeWriteTime } } });
      await prisma.stockTransfer.deleteMany({ where: { note: { contains: runId } } });
      await prisma.creditNote.deleteMany({ where: { reason: { contains: runId } } });
      await prisma.purchaseOrder.deleteMany({ where: { notes: { contains: runId } } });
      await prisma.purchase.deleteMany({ where: { notes: { contains: runId } } });
      await prisma.quotation.deleteMany({ where: { notes: { contains: runId } } });
      await prisma.invoice.deleteMany({ where: { notes: { contains: runId } } });
      await prisma.moneyMovement.deleteMany({
        where: {
          OR: [
            { note: { contains: runId } },
            { expense: { note: { contains: runId } } },
            { supplierEntry: { note: { contains: runId } } },
            { date: { gte: beforeWriteTime } },
          ],
        },
      });
      await prisma.expense.deleteMany({ where: { note: { contains: runId } } });
      await prisma.payment.deleteMany({ where: { note: { contains: runId } } });
      await prisma.supplierLedgerEntry.deleteMany({ where: { note: { contains: runId } } });
      await prisma.cheque.deleteMany({ where: { number: { in: [`CHQ-${runId}`, `CPCHQ-${runId}`, `INVCHQ-${runId}`] } } });
      await prisma.product.deleteMany({ where: { variant: `Var-${runId}` } });
      await prisma.customer.deleteMany({ where: { name: `MCP Test Cust ${runId}` } });
      await prisma.supplier.deleteMany({ where: { name: `MCP Test Sup ${runId}` } });
      await prisma.product.update({
        where: { id: sampleProduct.id },
        data: { latestCostPaisa: origLatestCostPaisa },
      });
      if (origCustProdPrice) {
        await prisma.customerProductPrice.upsert({
          where: { customerId_productId: { customerId: sampleCustomer.id, productId: sampleProduct.id } },
          update: { lastRatePaisa: origCustProdPrice.lastRatePaisa, updatedAt: origCustProdPrice.updatedAt },
          create: {
            customerId: sampleCustomer.id,
            productId: sampleProduct.id,
            lastRatePaisa: origCustProdPrice.lastRatePaisa,
            updatedAt: origCustProdPrice.updatedAt,
          },
        });
      } else {
        await prisma.customerProductPrice.deleteMany({
          where: { customerId: sampleCustomer.id, productId: sampleProduct.id },
        });
      }
      await prisma.mcpIdempotency.deleteMany({ where: { key: { contains: runId } } });
      await prisma.auditLog.deleteMany({ where: { createdAt: { gte: beforeWriteTime } } });
    }
  }

  // ── Invariant 6: Bad input is refused cleanly ───────────────────────────
  if (!ONLY || ONLY === "inv6") {
    console.log("\n[Invariant 6] Bad input is refused cleanly");

    const badCases: { label: string; tool: string; args: Record<string, unknown> }[] = [
      { label: "unknown customerId", tool: "get_customer_statement", args: { customerId: "cust_does_not_exist_999" } },
      { label: "unknown invoiceId", tool: "get_invoice_detail", args: { invoiceId: "inv_does_not_exist_999" } },
      { label: "unknown productId", tool: "get_stock_ledger", args: { productId: "prod_does_not_exist_999" } },
      { label: "unknown supplierId", tool: "get_supplier_statement", args: { supplierId: "sup_does_not_exist_999" } },
      { label: "unknown accountId", tool: "list_cash_bank_movements", args: { accountId: "acct_does_not_exist_999" } },
      { label: "negative limit", tool: "search_products", args: { limit: -5 } },
      { label: "zero limit", tool: "list_invoices", args: { limit: 0 } },
      { label: "huge limit", tool: "search_customers", args: { limit: 999999999 } },
      { label: "negative bill number", tool: "get_invoice_detail", args: { number: -1 } },
      { label: "huge bill number", tool: "get_invoice_detail", args: { number: 9999999999999 } },
      { label: "text where number expected (limit)", tool: "search_products", args: { limit: "twenty" } },
      { label: "text where number expected (minDays)", tool: "get_receivables_aging", args: { minDays: "thirty" } },
      { label: "invalid calendar date", tool: "list_invoices", args: { from: "2026-02-31" } },
      { label: "inverted date range", tool: "list_invoices", args: { from: "2026-12-20", to: "2026-12-01" } },
      { label: "single 'to' before default month start", tool: "get_sales_report", args: { view: "brand", to: "2026-01-31" } },
      { label: "invalid month", tool: "get_income_statement", args: { month: "2026-13" } },
      { label: "extra field on zero-arg tool", tool: "get_shop_context", args: { unexpectedField: "hack" } },
      { label: "extra field on search tool", tool: "search_products", args: { query: "pipe", extraField: 123 } },
      { label: "missing both invoiceId and number", tool: "get_invoice_detail", args: {} },
      { label: "both invoiceId and number provided", tool: "get_invoice_detail", args: { invoiceId: "abc", number: 1 } },
      { label: "both productId and brandId provided", tool: "get_stock_ledger", args: { productId: "p1", brandId: "b1" } },
      { label: "write commit missing idempotencyKey", tool: "record_expense", args: { mode: "commit", category: "Transport", amountRs: 100 } },
      { label: "write negative amountRs", tool: "record_expense", args: { mode: "preview", category: "Transport", amountRs: -50 } },
      { label: "write sub-paisa amountRs (0.001)", tool: "record_expense", args: { mode: "preview", category: "Transport", amountRs: 0.001 } },
      { label: "write 3-decimal amountRs (10.005)", tool: "record_cheque", args: { mode: "preview", number: "123", bank: "HBL", amountRs: 10.005, direction: "RECEIVED" } },
      { label: "write INT4 overflow amountRs (50M)", tool: "record_expense", args: { mode: "preview", category: "Transport", amountRs: 50_000_000 } },
      { label: "write huge amountRs", tool: "record_expense", args: { mode: "preview", category: "Transport", amountRs: 9_999_999_999 } },
      { label: "write text amountRs", tool: "record_cheque", args: { mode: "preview", number: "123", bank: "HBL", amountRs: "five hundred", direction: "RECEIVED" } },
      { label: "write unknown expense head", tool: "record_expense", args: { mode: "preview", category: "NotARealHead", amountRs: 100 } },
      { label: "write extra field rejected", tool: "record_cheque", args: { mode: "preview", number: "123", bank: "HBL", amountRs: 100, direction: "RECEIVED", extraHack: true } },
      { label: "transfer same source and dest rejected", tool: "create_stock_transfer", args: { mode: "preview", fromLocationId: "loc_shop", toLocationId: "loc_shop", items: [{ productId: "p1", qty: 1 }] } },
      { label: "purchase CREDIT without supplierId rejected", tool: "create_purchase", args: { mode: "preview", paidBy: "CREDIT", items: [{ productId: "p1", qty: 1, unitCostRs: 100 }] } },
      { label: "invoice negative qty rejected", tool: "create_invoice", args: { mode: "preview", customerId: "c1", items: [{ description: "X", qty: -2, rateRs: 100 }] } },
      { label: "invoice 4-decimal qty rejected", tool: "create_invoice", args: { mode: "preview", customerId: "c1", items: [{ description: "X", qty: 1.0005, rateRs: 100 }] } },
      { label: "quotation extra field rejected", tool: "create_quotation", args: { mode: "preview", customerId: "c1", items: [{ description: "X", qty: 1, rateRs: 100 }], quotationId: "cannot_edit" } },
      { label: "invoice forbidden replacesInvoiceId rejected", tool: "create_invoice", args: { mode: "preview", customerId: "c1", items: [{ description: "X", qty: 1, rateRs: 100 }], replacesInvoiceId: "inv_1" } },
      { label: "invoice forbidden isOld rejected", tool: "create_invoice", args: { mode: "preview", customerId: "c1", items: [{ description: "X", qty: 1, rateRs: 100 }], isOld: true } },
      { label: "invoice forbidden recordOnly rejected", tool: "create_invoice", args: { mode: "preview", customerId: "c1", items: [{ description: "X", qty: 1, rateRs: 100 }], recordOnly: true } },
      { label: "invoice CHEQUE payment with accountId rejected", tool: "create_invoice", args: { mode: "preview", customerId: (await prisma.customer.findFirstOrThrow({ where: { isCashCustomer: false, active: true } })).id, items: [{ description: "X", qty: 1, rateRs: 100 }], payments: [{ method: "CHEQUE", amountRs: 100, accountId: "acct_1", chequeNumber: "1", chequeBank: "HBL" }] } },
      { label: "purchase INT4 goods total overflow rejected", tool: "create_purchase", args: { mode: "preview", supplierId: (await prisma.supplier.findFirstOrThrow({ where: { active: true } })).id, paidBy: "CREDIT", items: [{ productId: (await prisma.product.findFirstOrThrow({ where: { active: true, colors: { none: {} } } })).id, qty: 1000, unitCostRs: 30000 }] } },
      { label: "return CASH_REFUND INT4 total overflow rejected", tool: "create_return", args: { mode: "preview", customerId: (await prisma.customer.findFirstOrThrow({ where: { isCashCustomer: false, active: true } })).id, refundMethod: "CASH_REFUND", items: [{ description: "Huge item", qty: 1000, rateRs: 30000 }] } },
      { label: "transfer duplicate-line INT4 qtyMilli overflow rejected", tool: "create_stock_transfer", args: { mode: "preview", fromLocationId: (await prisma.location.findMany({ orderBy: { name: "asc" } }))[0].id, toLocationId: (await prisma.location.findMany({ orderBy: { name: "asc" } }))[1]?.id ?? "loc_other", items: [{ productId: (await prisma.product.findFirstOrThrow({ where: { active: true, colors: { none: {} } } })).id, qty: 900000 }, { productId: (await prisma.product.findFirstOrThrow({ where: { active: true, colors: { none: {} } } })).id, qty: 900000 }, { productId: (await prisma.product.findFirstOrThrow({ where: { active: true, colors: { none: {} } } })).id, qty: 900000 }] } },
    ];

    for (const bc of badCases) {
      const tok = bc.tool.startsWith("record_") || bc.tool.startsWith("create_") ? ownerWriteTok.accessToken : ownerTok.accessToken;
      const r = await callTool(tok, bc.tool, bc.args);
      collectedOutputs.push({ label: `bad:${bc.label}`, text: r.rawText });
      assert(r.isError || Boolean(r.rpcError), `Bad input refused (${bc.label})`);
      assert(
        !/at\s+\S+\s+\(|node_modules|PrismaClient|SELECT\s+/i.test(r.rawText),
        `No stack trace or SQL leak (${bc.label})`,
        r.rawText.slice(0, 200)
      );
    }

    const badJson = await mcpRpc(ownerTok.accessToken, "{not valid json!!!");
    assert(badJson.status === 400, "Malformed JSON returns 400");
    assert(!/stack|node_modules/i.test(badJson.text), "Malformed JSON leaks no stack trace");

    const huge = await mcpRpc(ownerTok.accessToken, JSON.stringify({ pad: "x".repeat(300_000) }));
    assert(huge.status === 413, "Oversized body returns 413");
  }

  // ── Invariant 7: No secrets out ─────────────────────────────────────────
  if (!ONLY || ONLY === "inv7") {
    console.log("\n[Invariant 7] No secrets out");
    const dbUsers = await prisma.user.findMany({ select: { passwordHash: true } });
    const dbTokens = await prisma.oAuthToken.findMany({
      select: { accessTokenHash: true, refreshTokenHash: true },
    });

    const secrets: { name: string; value: string }[] = [
      { name: "DATABASE_URL", value: process.env.DATABASE_URL! },
      { name: "DIRECT_URL", value: process.env.DIRECT_URL! },
      ...(process.env.AUTH_SECRET ? [{ name: "AUTH_SECRET", value: process.env.AUTH_SECRET }] : []),
      { name: "raw owner access token", value: ownerTok.accessToken },
      { name: "raw owner refresh token", value: ownerTok.refreshToken },
      ...dbUsers.map((u, i) => ({ name: `User[${i}].passwordHash`, value: u.passwordHash })),
      ...dbTokens.flatMap((t, i) => [
        { name: `OAuthToken[${i}].accessTokenHash`, value: t.accessTokenHash },
        { name: `OAuthToken[${i}].refreshTokenHash`, value: t.refreshTokenHash },
      ]),
    ].filter((s) => s.value && s.value.length >= 8);

    const leaks: string[] = [];
    for (const out of collectedOutputs) {
      if (/\$2[abxy]\$\d{2}\$|postgresql:\/\//i.test(out.text)) {
        leaks.push(`${out.label} matched bcrypt/postgres pattern`);
      }
      for (const s of secrets) {
        if (out.text.includes(s.value)) {
          leaks.push(`${out.label} leaked ${s.name}`);
        }
      }
    }
    assert(collectedOutputs.length >= 20, `Scanned ${collectedOutputs.length} responses for secrets`);
    assert(leaks.length === 0, "Zero secrets, password hashes, or tokens leaked in any response", leaks.join("; "));
  }

  if (EVIDENCE_PATH && toolEvidence.length > 0) {
    fs.mkdirSync(path.dirname(EVIDENCE_PATH), { recursive: true });
    fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(toolEvidence, null, 2), "utf8");
    console.log(`\nSaved ${toolEvidence.length} tool call replies to ${EVIDENCE_PATH}`);
  }
} finally {
  await prisma.user.update({ where: { id: staff.id }, data: originalStaff }).catch(() => {});
  if (createdClientIds.length > 0) {
    await prisma.oAuthToken.deleteMany({ where: { clientId: { in: createdClientIds } } }).catch(() => {});
    await prisma.oAuthAuthCode.deleteMany({ where: { clientId: { in: createdClientIds } } }).catch(() => {});
    await prisma.oAuthClient.deleteMany({ where: { clientId: { in: createdClientIds } } }).catch(() => {});
  }
  await prisma.$disconnect();
}

console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
if (failed > 0) {
  console.error("Failures:\n - " + failures.join("\n - "));
  process.exit(1);
}
