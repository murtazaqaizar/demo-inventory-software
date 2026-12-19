import { getMcpResourceUrl, getRequestOrigin, MCP_SCOPES_SUPPORTED } from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";

export function GET(req: Request) {
  const origin = getRequestOrigin(req);
  return Response.json(
    {
      resource: getMcpResourceUrl(origin),
      authorization_servers: [origin],
      scopes_supported: [...MCP_SCOPES_SUPPORTED],
      bearer_methods_supported: ["header"],
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
