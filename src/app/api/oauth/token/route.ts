import { z } from "zod";
import { readBoundedText } from "@/lib/mcp/http";
import { exchangeAuthCode, getMcpResourceUrl, getRequestOrigin, refreshAccessToken } from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";

const MAX_TOKEN_BYTES = 16 * 1024;
const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

const authCodeSchema = z.object({
  grant_type: z.literal("authorization_code"),
  code: z.string().min(1).max(512),
  client_id: z.string().min(1).max(200),
  redirect_uri: z.string().min(1).max(500),
  code_verifier: z.string().min(43).max(128),
  resource: z.string().max(500).optional(),
});

// OAuth 2.1 §4.3.1: public clients MUST send client_id on refresh_token grants.
const refreshSchema = z.object({
  grant_type: z.literal("refresh_token"),
  refresh_token: z.string().min(1).max(512),
  client_id: z.string().min(1).max(200),
  resource: z.string().max(500).optional(),
});

async function parseBody(req: Request): Promise<{ ok: true; data: Record<string, string> } | { ok: false; status: 400 | 413 }> {
  const bounded = await readBoundedText(req, MAX_TOKEN_BYTES);
  if (!bounded.ok) return { ok: false, status: 413 };

  const ct = req.headers.get("content-type") ?? "";
  try {
    if (ct.includes("application/json")) {
      const json = JSON.parse(bounded.text);
      if (!json || typeof json !== "object" || Array.isArray(json)) return { ok: false, status: 400 };
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(json as Record<string, unknown>)) {
        if (typeof v === "string") out[k] = v;
      }
      return { ok: true, data: out };
    }
    const params = new URLSearchParams(bounded.text);
    const out: Record<string, string> = {};
    for (const [k, v] of params.entries()) out[k] = v;
    return { ok: true, data: out };
  } catch {
    return { ok: false, status: 400 };
  }
}

export async function POST(req: Request) {
  const parsedBody = await parseBody(req);
  if (!parsedBody.ok) {
    return Response.json(
      {
        error: "invalid_request",
        error_description: parsedBody.status === 413 ? "Request body too large." : "Unreadable request body.",
      },
      { status: parsedBody.status, headers: NO_STORE }
    );
  }
  const body = parsedBody.data;
  if (!body.grant_type) {
    return Response.json(
      { error: "invalid_request", error_description: "Missing grant_type." },
      { status: 400, headers: NO_STORE }
    );
  }

  const expectedResource = getMcpResourceUrl(getRequestOrigin(req));

  if (body.grant_type === "authorization_code") {
    const parsed = authCodeSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { error: "invalid_request", error_description: "Missing required authorization_code parameters." },
        { status: 400, headers: NO_STORE }
      );
    }
    const res = await exchangeAuthCode({
      code: parsed.data.code,
      clientId: parsed.data.client_id,
      redirectUri: parsed.data.redirect_uri,
      codeVerifier: parsed.data.code_verifier,
      resource: parsed.data.resource,
      expectedResource,
    });
    if (!res.ok) {
      return Response.json(
        { error: res.error, error_description: res.error_description },
        { status: res.status ?? 400, headers: NO_STORE }
      );
    }
    return Response.json(
      {
        access_token: res.access_token,
        token_type: res.token_type,
        expires_in: res.expires_in,
        refresh_token: res.refresh_token,
        scope: res.scope,
      },
      { status: 200, headers: NO_STORE }
    );
  }

  if (body.grant_type === "refresh_token") {
    const parsed = refreshSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { error: "invalid_request", error_description: "Missing required refresh_token or client_id parameter." },
        { status: 400, headers: NO_STORE }
      );
    }
    const res = await refreshAccessToken({
      refreshToken: parsed.data.refresh_token,
      clientId: parsed.data.client_id,
      resource: parsed.data.resource,
      expectedResource,
    });
    if (!res.ok) {
      return Response.json(
        { error: res.error, error_description: res.error_description },
        { status: res.status ?? 400, headers: NO_STORE }
      );
    }
    return Response.json(
      {
        access_token: res.access_token,
        token_type: res.token_type,
        expires_in: res.expires_in,
        refresh_token: res.refresh_token,
        scope: res.scope,
      },
      { status: 200, headers: NO_STORE }
    );
  }

  return Response.json(
    { error: "unsupported_grant_type", error_description: "Supported grants: authorization_code, refresh_token." },
    { status: 400, headers: NO_STORE }
  );
}
