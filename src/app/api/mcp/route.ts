import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { readBoundedText } from "@/lib/mcp/http";
import { authenticateMcpRequest, getRequestOrigin, unauthorizedMcpResponse } from "@/lib/mcp/oauth";
import { createMcpServer } from "@/lib/mcp/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 256 * 1024;

export async function POST(req: Request): Promise<Response> {
  const origin = getRequestOrigin(req);
  const hasAuth = req.headers.has("authorization");
  const actor = await authenticateMcpRequest(req);
  if (!actor) {
    return unauthorizedMcpResponse(origin, hasAuth);
  }

  const bounded = await readBoundedText(req, MAX_BODY_BYTES);
  if (!bounded.ok) {
    return Response.json(
      { jsonrpc: "2.0", error: { code: -32600, message: "Request body too large." }, id: null },
      { status: 413, headers: { "Cache-Control": "no-store" } }
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(bounded.text);
  } catch {
    return Response.json(
      { jsonrpc: "2.0", error: { code: -32700, message: "Parse error: request body must be valid JSON." }, id: null },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const server = createMcpServer(actor, origin);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: MAX_BODY_BYTES,
  });

  try {
    await server.connect(transport);
    const response = await transport.handleRequest(req, { parsedBody });
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch {
    return Response.json(
      { jsonrpc: "2.0", error: { code: -32603, message: "Internal MCP server error." }, id: null },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

export async function GET(req: Request): Promise<Response> {
  const origin = getRequestOrigin(req);
  const actor = await authenticateMcpRequest(req);
  if (!actor) {
    return unauthorizedMcpResponse(origin, req.headers.has("authorization"));
  }
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. Use POST for stateless MCP requests." }, id: null },
    { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } }
  );
}

export async function DELETE(req: Request): Promise<Response> {
  const origin = getRequestOrigin(req);
  const actor = await authenticateMcpRequest(req);
  if (!actor) {
    return unauthorizedMcpResponse(origin, req.headers.has("authorization"));
  }
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. Stateless MCP server has no server-side sessions." }, id: null },
    { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } }
  );
}
