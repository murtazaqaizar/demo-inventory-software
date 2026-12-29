"use client";

import { useActionState, useState } from "react";
import {
  changePassword,
  createDemoLogin,
  createUser,
  extendDemoLogin,
  revokeMcpToken,
  setPermissions,
  toggleUserActive,
  toggleUserMcp,
  type ActionResult,
  type DemoLoginResult,
} from "./actions";
import { NEEDS, PERMISSIONS, type Permission } from "@/lib/permissions";
import { Button, Panel, Input, Label, Select } from "@/components/ui";
import { PasswordInput } from "@/components/password-input";

export function ChangePasswordForm({ userId, username }: { userId: string; username: string }) {
  const [state, formAction, pending] = useActionState(
    async (_p: ActionResult, fd: FormData) => changePassword(fd),
    { ok: false }
  );
  return (
    <form action={formAction} className="grid grid-cols-1 gap-3 sm:grid-cols-3 sm:items-end">
      <input type="hidden" name="userId" value={userId} />
      <div>
        <Label htmlFor={`pw-${userId}`}>New password</Label>
        <PasswordInput id={`pw-${userId}`} name="newPassword" required autoComplete="new-password" />
      </div>
      <div>
        <Label htmlFor={`cf-${userId}`}>Confirm</Label>
        <PasswordInput id={`cf-${userId}`} name="confirm" required autoComplete="new-password" />
      </div>
      <div>
        <Button type="submit" disabled={pending}>
          {pending ? "Saving…" : `Update ${username}`}
        </Button>
      </div>
      {state.error && <p className="text-sm text-bad sm:col-span-3">{state.error}</p>}
      {state.ok && state.message && <p className="text-sm text-ok sm:col-span-3">{state.message}</p>}
    </form>
  );
}

export function AddUserForm() {
  const [state, formAction, pending] = useActionState(
    async (_p: ActionResult, fd: FormData) => createUser(fd),
    { ok: false }
  );
  return (
    <Panel pad>
      <h2 className="mb-1 font-semibold text-ink">Add a login</h2>
      <p className="mb-3 text-sm text-ink-muted">
        Give each person their own login so the activity log shows who did what.
      </p>
      <form action={formAction} className="grid grid-cols-1 gap-3 sm:grid-cols-5 sm:items-end">
        <div>
          <Label htmlFor="u-name">Full name</Label>
          <Input id="u-name" name="name" required placeholder="Ahmed Ali" />
        </div>
        <div>
          <Label htmlFor="u-username">Username</Label>
          <Input id="u-username" name="username" required placeholder="ahmed" />
        </div>
        <div>
          <Label htmlFor="u-pw">Password</Label>
          <PasswordInput id="u-pw" name="password" required autoComplete="new-password" />
        </div>
        <div>
          <Label htmlFor="u-role">Role</Label>
          <Select id="u-role" name="role" defaultValue="STAFF">
            <option value="STAFF">Staff</option>
            <option value="OWNER">Owner</option>
          </Select>
        </div>
        <div>
          <Button type="submit" disabled={pending}>
            {pending ? "Adding…" : "Add login"}
          </Button>
        </div>
        {state.error && <p className="text-sm text-bad sm:col-span-5">{state.error}</p>}
        {state.ok && state.message && <p className="text-sm text-ok sm:col-span-5">{state.message}</p>}
      </form>
    </Panel>
  );
}

// No 0/o, 1/l/i: the client may have to type it from a phone screen.
const PASSWORD_CHARS = "abcdefghjkmnpqrstuvwxyz23456789";
const randomPassword = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(12)), (n) => PASSWORD_CHARS[n % PASSWORD_CHARS.length]).join("");

export function DemoLoginForm({ link, today }: { link: string; today: string }) {
  // Controlled, so a refused form keeps what was typed (React clears the rest).
  const [clientName, setClientName] = useState("");
  const [password, setPassword] = useState("");
  const [validFor, setValidFor] = useState("48h");
  const [untilDate, setUntilDate] = useState("");
  const [copied, setCopied] = useState<"" | "yes" | "failed">("");

  const [state, formAction, pending] = useActionState(
    async (_p: DemoLoginResult & { text?: string }, fd: FormData): Promise<DemoLoginResult & { text?: string }> => {
      setCopied("");
      const res = await createDemoLogin(fd);
      if (!res.ok || !res.login) return res;
      // The only copy of the password: the database keeps a scrambled one.
      const text = [
        `Demo login for ${String(fd.get("clientName")).trim()}`,
        `Link: ${link}`,
        `Username: ${res.login.username}`,
        `Password: ${fd.get("password")}`,
        `Works until: ${res.login.until}`,
        "",
        "This login is only for you. Please don't share it.",
      ].join("\n");
      setClientName("");
      setPassword("");
      return { ...res, text };
    },
    { ok: false }
  );

  return (
    <Panel pad>
      <h2 className="mb-1 font-semibold text-ink">New demo login</h2>
      <p className="mb-3 text-sm text-ink-muted">
        For one client. It opens Billing, Products and Customer Credit only, and stops by itself.
      </p>
      <form action={formAction} className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:items-end xl:grid-cols-[1fr_1.3fr_1.3fr_auto]">
        <div>
          <Label htmlFor="d-name">Client name</Label>
          <Input id="d-name" name="clientName" required maxLength={60} placeholder="Ali Traders" autoComplete="off"
            value={clientName} onChange={(e) => setClientName(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="d-pw">Password</Label>
          <div className="flex max-w-[480px] gap-2">
            <Input id="d-pw" name="password" required minLength={8} autoComplete="off" autoCapitalize="none" spellCheck={false}
              className="min-w-0 font-mono" value={password} onChange={(e) => setPassword(e.target.value)} />
            <Button type="button" variant="secondary" className="shrink-0 px-3" onClick={() => setPassword(randomPassword())}>
              Generate
            </Button>
          </div>
        </div>
        <div>
          <Label htmlFor="d-valid">Valid for</Label>
          <div className="flex max-w-[480px] gap-2">
            <Select id="d-valid" name="validFor" value={validFor} onChange={(e) => setValidFor(e.target.value)}>
              <option value="24h">24 hours</option>
              <option value="48h">48 hours</option>
              <option value="7d">7 days</option>
              <option value="date">End date</option>
            </Select>
            {validFor === "date" && (
              <Input type="date" name="untilDate" aria-label="Last day" required min={today}
                value={untilDate} onChange={(e) => setUntilDate(e.target.value)} />
            )}
          </div>
        </div>
        <div>
          <Button type="submit" disabled={pending}>
            {pending ? "Creating…" : "Create demo login"}
          </Button>
        </div>
      </form>
      <div aria-live="polite">
        {state.error && <p className="mt-3 text-sm text-bad">{state.error}</p>}
        {state.text && (
          <div className="mt-4 rounded-control border border-line bg-surface-alt px-4 py-4">
            <p className="mb-2 text-sm text-ink">
              Login created. Copy this message for the client now: the password can&apos;t be shown again.
            </p>
            <pre className="mb-3 whitespace-pre-wrap break-words font-mono text-[13px] text-ink">{state.text}</pre>
            <Button
              type="button"
              variant="secondary"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(state.text!);
                  setCopied("yes");
                } catch {
                  setCopied("failed");
                }
              }}
            >
              {copied === "yes" ? "Copied" : "Copy message"}
            </Button>
            {copied === "failed" && (
              <p className="mt-2 text-sm text-bad">This browser blocked copying. Select the message above and copy it yourself.</p>
            )}
          </div>
        )}
      </div>
    </Panel>
  );
}

export function ExtendDemoLogin({ userId }: { userId: string }) {
  const [state, formAction, pending] = useActionState(
    async (_p: ActionResult, fd: FormData) => extendDemoLogin(fd),
    { ok: false }
  );
  return (
    <form action={formAction} className="flex items-center gap-2">
      <input type="hidden" name="userId" value={userId} />
      <Button type="submit" variant="secondary" disabled={pending} className="px-3 py-1.5">
        {pending ? "…" : "Add 24 hours"}
      </Button>
      {state.error && <span className="text-[13px] text-bad">{state.error}</span>}
    </form>
  );
}

export function ToggleActive({ userId, active }: { userId: string; active: boolean }) {
  const [state, formAction, pending] = useActionState(
    async (_p: ActionResult, fd: FormData) => toggleUserActive(fd),
    { ok: false }
  );
  return (
    <form action={formAction} className="flex items-center gap-2">
      <input type="hidden" name="userId" value={userId} />
      <Button type="submit" variant="secondary" disabled={pending} className="px-3 py-1.5">
        {pending ? "…" : active ? "Deactivate" : "Reactivate"}
      </Button>
      {state.error && <span className="text-[13px] text-bad">{state.error}</span>}
    </form>
  );
}

// The owner's tick list for one staff login (client request 2026-12-05).
// Grouped like the top menu, so each box sits under the tab it opens.
const GROUPS = ["Sell", "Stock", "Money"] as const;

export function PermissionsForm({
  userId,
  username,
  permissions,
}: {
  userId: string;
  username: string;
  permissions: string[];
}) {
  const [state, formAction, pending] = useActionState(
    async (_p: ActionResult, fd: FormData) => setPermissions(fd),
    { ok: false }
  );
  // Pages switched off on the form right now: the switches inside them (NEEDS)
  // are greyed out, and a greyed-out box is saved as off.
  const [off, setOff] = useState<Permission[]>(() =>
    PERMISSIONS.map((p) => p.key).filter((k) => !permissions.includes(k))
  );
  return (
    <form action={formAction} className="mb-5 rounded-control border border-line bg-surface-alt px-4 py-4">
      <input type="hidden" name="userId" value={userId} />
      <p className="mb-3 text-[13px] font-medium text-ink-muted">
        What {username} can open and do. Unticked pages are hidden from the menu and refused by the server.
      </p>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {GROUPS.map((g) => (
          <fieldset key={g}>
            <legend className="mb-1.5 text-[13px] font-semibold uppercase tracking-wide text-ink-muted">{g}</legend>
            <div className="flex flex-col gap-1.5">
              {PERMISSIONS.filter((p) => p.group === g).map((p) => {
                const page = NEEDS[p.key];
                const disabled = !!page && off.includes(page);
                return (
                <label
                  key={p.key}
                  className={`flex items-start gap-2 text-[15px] text-ink ${page ? "ml-6" : ""} ${disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer"}`}
                >
                  <input
                    type="checkbox"
                    name="perm"
                    value={p.key}
                    defaultChecked={permissions.includes(p.key)}
                    disabled={disabled}
                    onChange={(e) =>
                      setOff(e.target.checked ? off.filter((k) => k !== p.key) : [...off, p.key])
                    }
                    className="mt-1 h-4 w-4 shrink-0 accent-[var(--color-accent)]"
                  />
                  <span>
                    {p.label}
                    {"hint" in p && p.hint && (
                      <span className="block text-[13px] text-ink-muted">{p.hint}</span>
                    )}
                  </span>
                </label>
                );
              })}
            </div>
          </fieldset>
        ))}
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button type="submit" variant="secondary" disabled={pending}>
          {pending ? "Saving…" : "Save permissions"}
        </Button>
        <span className="text-[13px] text-ink-muted">
          Users, Shop details and the Activity log are always owner-only.
        </span>
        {state.error && <span className="text-sm text-bad">{state.error}</span>}
        {state.ok && state.message && <span className="text-sm text-ok">{state.message}</span>}
      </div>
    </form>
  );
}

export function ToggleMcp({ userId, enabled }: { userId: string; enabled: boolean }) {
  const [state, formAction, pending] = useActionState(
    async (_p: ActionResult, fd: FormData) => toggleUserMcp(fd),
    { ok: false }
  );
  return (
    <form action={formAction} className="flex items-center gap-2">
      <input type="hidden" name="userId" value={userId} />
      <Button type="submit" variant="secondary" disabled={pending} className="px-3 py-1.5">
        {pending ? "…" : enabled ? "Disable AI" : "Enable AI"}
      </Button>
      {state.error && <span className="text-[13px] text-bad">{state.error}</span>}
    </form>
  );
}

export function RevokeMcpTokenButton({ tokenId }: { tokenId: string }) {
  const [state, formAction, pending] = useActionState(
    async (_p: ActionResult, fd: FormData) => revokeMcpToken(fd),
    { ok: false }
  );
  return (
    <form action={formAction} className="flex items-center gap-2">
      <input type="hidden" name="tokenId" value={tokenId} />
      <Button type="submit" variant="secondary" disabled={pending} className="px-3 py-1.5">
        {pending ? "…" : "Revoke"}
      </Button>
      {state.error && <span className="text-[13px] text-bad">{state.error}</span>}
    </form>
  );
}

export function McpEndpointCopy({ endpoint }: { endpoint: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <code className="rounded-control border border-line bg-surface-alt px-3 py-1.5 font-mono text-[13px] text-ink">
        {endpoint}
      </code>
      <Button
        type="button"
        variant="secondary"
        className="px-3 py-1.5"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(endpoint);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          } catch {
            // clipboard unavailable
          }
        }}
      >
        {copied ? "Copied" : "Copy URL"}
      </Button>
    </div>
  );
}
