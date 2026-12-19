import { z } from "zod";
import { allowDcrRequest, readBoundedText } from "@/lib/mcp/http";
import { isValidRedirectUri, registerOAuthClient } from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";

const MAX_DCR_BYTES = 16 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };

const registerSchema = z.object({
  client_name: z.string().trim().min(1).max(100).default("MCP Client"),
  redirect_uris: z.array(z.string().trim().min(1).max(500)).min(1).max(10),
  token_endpoint_auth_method: z.enum(["none"]).optional(),
});

export async function POST(req: Request) {
  const rateKey = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  if (!allowDcrRequest(rateKey, 30)) {
    return Response.json(
      { error: "too_many_requests", error_description: "Too many client registrations. Try again shortly." },
      { status: 429, headers: NO_STORE }
    );
  }

  const bounded = await readBoundedText(req, MAX_DCR_BYTES);
  if (!bounded.ok) {
    return Response.json(
      { error: "invalid_client_metadata", error_description: "Request body too large." },
      { status: 413, headers: NO_STORE }
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(bounded.text);
  } catch {
    return Response.json(
      { error: "invalid_client_metadata", error_description: "Request body must be valid JSON." },
      { status: 400, headers: NO_STORE }
    );
  }

  const parsed = registerSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: "invalid_client_metadata", error_description: "Invalid client registration payload." },
      { status: 400, headers: NO_STORE }
    );
  }

  for (const uri of parsed.data.redirect_uris) {
    if (!isValidRedirectUri(uri)) {
      return Response.json(
        {
          error: "invalid_redirect_uri",
          error_description: "Redirect URIs must use HTTPS (or HTTP on localhost/127.0.0.1) with no fragment or credentials.",
        },
        { status: 400, headers: NO_STORE }
      );
    }
  }

  const reg = await registerOAuthClient({
    clientName: parsed.data.client_name,
    redirectUris: parsed.data.redirect_uris,
  });
  if (!reg.ok) {
    return Response.json(
      { error: "server_error", error_description: reg.error },
      { status: 429, headers: NO_STORE }
    );
  }

  const { client } = reg;
  return Response.json(
    {
      client_id: client.clientId,
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
    },
    { status: 201, headers: NO_STORE }
  );
}
