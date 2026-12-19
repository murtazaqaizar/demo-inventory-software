"use client";

import { useActionState } from "react";
import { handleAuthorize, type AuthorizeState } from "./actions";
import { PasswordInput } from "@/components/password-input";
import { Button, inputClass } from "@/components/ui";

export function AuthorizeForm(props: {
  clientId: string;
  clientName: string;
  redirectUri: string;
  redirectHost: string;
  codeChallenge: string;
  state: string;
  resource: string;
  signedInUser: { name: string; username: string; role: string; mcpEnabled: boolean } | null;
}) {
  const [formState, formAction, pending] = useActionState<AuthorizeState, FormData>(handleAuthorize, {});

  return (
    <form action={formAction} className="space-y-4">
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

      {props.signedInUser ? (
        <div className="rounded-control border border-line bg-surface-alt px-4 py-3 text-sm">
          <p className="font-medium text-ink">
            Signed in as {props.signedInUser.name}{" "}
            <span className="font-mono text-ink-muted">({props.signedInUser.username})</span>
          </p>
          <p className="mt-1 text-ink-muted">
            Role: <span className="font-medium text-ink">{props.signedInUser.role}</span> · Read-only shop data matching your account permissions.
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
