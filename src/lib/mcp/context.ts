import { AsyncLocalStorage } from "node:async_hooks";
import type { McpActor } from "@/lib/mcp/oauth";

const mcpActorStorage = new AsyncLocalStorage<McpActor>();

/**
 * Run a callback (such as an existing Next.js Server Action) with the
 * authenticated MCP actor bound to this async execution context.
 */
export function runWithMcpActor<T>(actor: McpActor, fn: () => Promise<T>): Promise<T> {
  return mcpActorStorage.run(actor, fn);
}

/** Return the active MCP actor if currently inside an authenticated /api/mcp tool call. */
export function getMcpActor(): McpActor | undefined {
  return mcpActorStorage.getStore();
}
