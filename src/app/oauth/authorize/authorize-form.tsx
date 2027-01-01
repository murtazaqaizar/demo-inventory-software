"use client";

import { startTransition, useActionState, useState } from "react";
import { handleAuthorize, type AuthorizeState } from "./actions";
import { PasswordInput } from "@/components/password-input";
import { Button, inputClass } from "@/components/ui";
import { formDataOf } from "@/lib/use-save-form";

export function AuthorizeForm(props: {
  clientId: string;
  clientName: string;
  redirectUri: string;
  redirectHost: string;
  codeChallenge: string;
  state: string;
  resource: string;
  requestedScope: string;
  signedInUser: { name: string; username: string; role: string; mcpEnabled: boolean } | null;
}) {
  const [formState, formAction, pending] = useActionState<AuthorizeState, FormData>(handleAuthorize, {});
  const requestsWrite = props.requestedScope.split(/\s+/).includes("mcp:write");
  const [grantedScope, setGrantedScope] = useState<string>(requestsWrite ? "mcp:read mcp:write" : "mcp:read");

  return (
    // Sent by hand: after a wrong password React would empty the form, and the
    // access level went back from "Read-only" to data entry without a word.
    <form
      action={formAction}
      onSubmit={(e) => {
        e.preventDefault();
        const fd = formDataOf(e);
        startTransition(() => formAction(fd));
      }}
      className="space-y-4"
    >
      <input type="hidden" name="client_id" value={props.clientId} />
      <input type="hidden" name="redirect_uri" value={props.redirectUri} />
      <input type="hidden" name="code_challenge" value={props.codeChallenge} />
      <input type="hidden" name="state" value={props.state} />
      <input type="hidden" name="resource" value={props.resource} />

      <div className="rounded-control border border-line bg-surface-alt px-4 py-3 text-xs text-ink-muted">
        <p className="font-semibold text-ink">Verify redirect destination before approving</p>
        <p className="mt-1">
          Destination host: <span className="font-mono font-semibold text-ink">{props.redirectHost}</span>
        </p>
        <p className="mt-1 break-all font-mono text-[12px]">{props.redirectUri}</p>
      </div>

      <fieldset className="rounded-control border border-line bg-surface-alt px-4 py-3 text-sm">
        <legend className="px-1 text-xs font-semibold uppercase tracking-wide text-ink-muted">Access level</legend>
        <div className="space-y-2 pt-1">
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="radio"
              name="granted_scope"
              value="mcp:read"
              checked={grantedScope === "mcp:read"}
              onChange={() => setGrantedScope("mcp:read")}
              className="mt-1 h-4 w-4 accent-[var(--color-accent)]"
            />
            <span>
              <span className="font-medium text-ink">Read-only</span>
              <span className="block text-xs text-ink-muted">
                View reports, stock, balances, and statements matching your login permissions.
              </span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="radio"
              name="granted_scope"
              value="mcp:read mcp:write"
              checked={grantedScope === "mcp:read mcp:write"}
              onChange={() => setGrantedScope("mcp:read mcp:write")}
              className="mt-1 h-4 w-4 accent-[var(--color-accent)]"
            />
            <span>
              <span className="font-medium text-ink">Read + Guided Data Entry</span>
              <span className="block text-xs text-ink-muted">
                Also create bills, quotations, purchases, POs, returns, transfers, payments, expenses, cheques, and catalog entries (preview-first; no voids, reversals, or deletes).
              </span>
            </span>
          </label>
        </div>
      </fieldset>

      {props.signedInUser ? (
        <div className="rounded-control border border-line bg-surface-alt px-4 py-3 text-sm">
          <p className="font-medium text-ink">
            Signed in as {props.signedInUser.name}{" "}
            <span className="font-mono text-ink-muted">({props.signedInUser.username})</span>
          </p>
          <p className="mt-1 text-ink-muted">
            Role: <span className="font-medium text-ink">{props.signedInUser.role}</span> · Access stays strictly limited to your account permissions.
          </p>
          {!props.signedInUser.mcpEnabled && (
            <p className="mt-2 font-medium text-bad">
              AI / MCP access is currently disabled for this login. Ask the owner to enable it on the Users page.
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <div>
            <label htmlFor="oauth-username" className="mb-1 block text-[13px] font-medium text-ink-muted">
              Username
            </label>
            <input id="oauth-username" name="username" required autoComplete="username" className={inputClass} />
          </div>
          <div>
            <label htmlFor="oauth-password" className="mb-1 block text-[13px] font-medium text-ink-muted">
              Password
            </label>
            <PasswordInput id="oauth-password" name="password" required autoComplete="current-password" />
          </div>
        </div>
      )}

      {formState.error && (
        <p className="rounded-control border border-bad/30 bg-bad-soft px-3.5 py-2.5 text-sm text-bad">
          {formState.error}
        </p>
      )}

      <div className="flex items-center gap-3 pt-1">
        <Button
          type="submit"
          name="decision"
          value="allow"
          disabled={pending || (props.signedInUser !== null && !props.signedInUser.mcpEnabled)}
          className="flex-1"
        >
          {pending ? "Authorizing…" : `Allow ${props.clientName}`}
        </Button>
        <Button type="submit" name="decision" value="deny" variant="secondary" formNoValidate disabled={pending}>
          Deny
        </Button>
      </div>
    </form>
  );
}
