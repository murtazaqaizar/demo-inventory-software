import { headers } from "next/headers";
import { prisma } from "@/lib/prisma";
import { requireOwnerPage } from "@/lib/guards";
import { dateInputValue, dateTimeLabel } from "@/lib/dates";
import { isExpired } from "@/lib/login-guard";
import { getMcpResourceUrl, getOriginFromHost } from "@/lib/mcp/oauth";
import { Badge, EmptyState, Panel, PanelHeader, PageHeader } from "@/components/ui";
import {
  AddUserForm,
  ChangePasswordForm,
  DemoLoginForm,
  ExtendDemoLogin,
  McpEndpointCopy,
  PermissionsForm,
  RevokeMcpTokenButton,
  ToggleActive,
  ToggleMcp,
} from "./user-forms";

export default async function UsersPage() {
  await requireOwnerPage(); // OWNER only (feature 30)

  const [users, mcpTokens, reqHeaders] = await Promise.all([
    prisma.user.findMany({
      orderBy: [{ active: "desc" }, { role: "asc" }, { name: "asc" }],
    }),
    prisma.oAuthToken.findMany({
      where: { revokedAt: null, refreshExpiresAt: { gt: new Date() } },
      select: {
        id: true,
        clientName: true,
        scope: true,
        createdAt: true,
        expiresAt: true,
        user: { select: { username: true, role: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
    headers(),
  ]);
  const origin = getOriginFromHost(reqHeaders.get("host"));
  const mcpEndpoint = getMcpResourceUrl(origin);

  return (
    <div>
      <PageHeader
        title="Users"
        description="Logins, roles and what each staff login can open. Passwords are stored scrambled (hashed) — never in plain text."
      />

      <div className="mb-6">
        <DemoLoginForm link={origin} today={dateInputValue(new Date())} />
      </div>

      <div className="mb-6">
        <AddUserForm />
      </div>

      {/* One panel holding a list, not a panel per user. */}
      <Panel>
        <PanelHeader title={`Logins (${users.length})`} />
        {users.length === 0 && (
          <EmptyState>No logins yet. Add one above to give someone access.</EmptyState>
        )}
        {users.map((u) => (
          <div
            key={u.id}
            className={`border-b border-line px-6 py-5 last:border-0 ${
              u.active ? "" : "opacity-60"
            }`}
          >
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="font-semibold text-ink">{u.name}</p>
                <p className="text-[13px] text-ink-muted">
                  username: <span className="font-mono">{u.username}</span>
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="neutral">{u.role}</Badge>
                {u.mcpEnabled && <Badge tone="green">AI / MCP</Badge>}
                {!u.active && <Badge tone="red">Deactivated</Badge>}
                {u.expiresAt && (
                  <Badge tone={isExpired(u) ? "red" : "amber"}>
                    {isExpired(u) ? "Ended" : "Ends"} {dateTimeLabel(u.expiresAt)}
                  </Badge>
                )}
                {u.active && u.expiresAt && <ExtendDemoLogin userId={u.id} />}
                {u.active && <ToggleMcp userId={u.id} enabled={u.mcpEnabled} />}
                <ToggleActive userId={u.id} active={u.active} />
              </div>
            </div>
            {u.active && u.role === "STAFF" && (
              <PermissionsForm userId={u.id} username={u.username} permissions={u.permissions} />
            )}
            {u.active && <ChangePasswordForm userId={u.id} username={u.username} />}
          </div>
        ))}
      </Panel>

      <div className="mt-6">
        <Panel>
          <PanelHeader title={`AI Assistant (MCP) Access (${mcpTokens.length} active)`} />
          <div className="border-b border-line px-6 py-4">
            <p className="mb-2 text-[13px] text-ink-muted">
              Connect Claude, ChatGPT, or Gemini using OAuth 2.1 with any login that has AI / MCP enabled (read-only or guided data entry chosen at sign-in).
            </p>
            <p className="mb-2 text-[13px] font-medium text-ink-muted">Remote MCP Server URL</p>
            <McpEndpointCopy endpoint={mcpEndpoint} />
            <p className="mt-3 text-[13px] text-ink-muted">
              Monitor what AI assistants did and undo changes within 24 hours on{" "}
              <a href="/ai-activity" className="font-medium text-accent underline underline-offset-2">
                AI Activity Monitor →
              </a>
            </p>
          </div>
          {mcpTokens.length === 0 ? (
            <EmptyState>No AI assistants connected yet.</EmptyState>
          ) : (
            mcpTokens.map((t) => (
              <div
                key={t.id}
                className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-4 last:border-0"
              >
                <div>
                  <p className="font-medium text-ink">{t.clientName}</p>
                  <p className="text-[13px] text-ink-muted">
                    User: <span className="font-mono">{t.user.username}</span> ({t.user.role}) · Scope:{" "}
                    <span className="font-mono">{t.scope}</span> · Connected{" "}
                    {t.createdAt.toLocaleDateString("en-PK", { day: "numeric", month: "short", year: "numeric" })}
                  </p>
                </div>
                <RevokeMcpTokenButton tokenId={t.id} />
              </div>
            ))
          )}
        </Panel>
      </div>

      <p className="mt-6 max-w-[72ch] text-[15px] text-ink-muted">
        Deactivating a login keeps its history in the activity log. Change the default
        passwords before the shop starts using the system.
      </p>
    </div>
  );
}
