// Next 16 renamed `middleware` -> `proxy`. NextAuth's `auth` wrapper has the same
// signature, so we export it as the proxy function to gate routes behind login.
export { auth as proxy } from "@/auth";

export const config = {
  // Run on everything except Next internals, auth/OAuth/MCP endpoints, well-known metadata, and static assets.
  // /api/mcp enforces its own OAuth 2.1 Bearer authentication; /oauth/authorize enforces its own user sign-in.
  matcher: ["/((?!api/auth|api/mcp|api/oauth|oauth/authorize|\\.well-known|_next/static|_next/image|favicon.ico).*)"],
};
