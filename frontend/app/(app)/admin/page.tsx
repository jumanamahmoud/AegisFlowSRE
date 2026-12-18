"use client";

// Administration (FR-47, FR-55): who can sign in and with which role, and the secret keys monitoring
// tools use to send alerts. Administrators only; the backend checks the role
// on every call and records every change on the audit log.

import { Menu } from "@base-ui/react/menu";
import { cn } from "cn";
import { Check, ChevronDown, Copy, KeyRound } from "lucide-react";
import { useCallback, useState } from "react";

import { AdminOnly } from "@/components/admin-only";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Input, Select } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth, useMe } from "@/lib/auth";
import { type Tone, formatDateTime, humanize } from "@/lib/format";
import {
  ALERT_SOURCES,
  type AccountStatus,
  type AdminChange,
  type AlertSourceName,
  type ApiKey,
  type ApiKeyCreated,
  type InviteDelivery,
  type InviteResult,
  type Role,
  type UserAccount,
} from "@/lib/types";
import { useQuery } from "@/lib/use-query";
import { KEY_HEADER_HELP, webhookUrl } from "@/lib/webhooks";

const ROLES: { value: Role; label: string; help: string }[] = [
  { value: "viewer", label: "Viewer", help: "can look, can't change anything" },
  { value: "responder", label: "Responder", help: "works on incidents" },
  { value: "admin", label: "Administrator", help: "also manages people, keys and triage" },
];

export default function AdminPage() {
  return (
    <AdminOnly>
      <div className="space-y-10">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-balance">Administration</h1>
          <p className="mt-1 text-sm text-pretty text-muted-foreground">
            Manage team accounts, roles (Viewer, Responder, Administrator), and revocable monitoring-tool API keys.
          </p>
        </div>
        <People />
        <ApiKeys />
      </div>
    </AdminOnly>
  );
}

/** The mockup's table look: rounded card, tinted header row with small capitals. */
const TABLE_BOX = "overflow-x-auto rounded-xl border bg-card shadow-xs";
const HEAD = "border-b bg-muted/60 text-xs font-semibold tracking-wide text-muted-foreground uppercase";
const TH = "px-4 py-2.5 font-semibold";
const TD = "px-4 py-3.5";

// --- people and roles (FR-47, FR-55) ----------------------------------------------

/** The dashboard's set-password page, where an invitation link lands. */
function welcomeUrl(): string {
  return `${window.location.origin}/welcome`;
}

const STATUS: Record<AccountStatus, { label: string; tone: Tone }> = {
  active: { label: "Active", tone: "success" },
  invited: { label: "Invited · pending password", tone: "warning" },
  switched_off: { label: "Switched off", tone: "neutral" },
};

const ROLE_TONE: Record<Role, Tone> = { admin: "info", responder: "neutral", viewer: "neutral" };

const CHANNEL_LABEL = { slack: "Slack", email: "Email", sms: "SMS" } as const;

/** "Slack · Email · SMS", "Email only" or "None set up". */
function channelsText(u: UserAccount): string {
  if (u.status === "switched_off") return "—";
  const list = u.channels ?? [];
  if (!list.length) return "None set up";
  if (list.length === 1) return `${CHANNEL_LABEL[list[0]]} only`;
  return list.map((c) => CHANNEL_LABEL[c]).join(" · ");
}

/** The line under the account pill. */
function statusDetail(u: UserAccount): string {
  if (u.status === "invited" && u.link_opened) return "Opened the link but hasn't chosen a password: send a new invitation";
  if (u.status === "invited")
    return `Invited ${u.invited_at ? formatDateTime(u.invited_at) : ""}${u.invited_by ? ` by ${u.invited_by}` : ""}`;
  if (u.status === "switched_off")
    return `Since ${u.disabled_at ? formatDateTime(u.disabled_at) : "—"}${u.disabled_by ? ` by ${u.disabled_by}` : ""}`;
  return u.last_sign_in_at ? `Last signed in ${formatDateTime(u.last_sign_in_at)}` : "Hasn't signed in yet";
}

type PendingAction = { kind: "switch_off" | "remove"; user: UserAccount };

function personName(u: { display_name?: string | null; email: string | null; user_id: string }): string {
  return u.display_name || u.email || u.user_id;
}

const ROLE_LABEL = Object.fromEntries(
  ROLES.map((r) => [r.value, r.label]),
) as Record<Role, string>;

/** A role change waiting for the administrator to confirm it. */
type RoleChange = { user: UserAccount; to: Role };

/** Giving or taking away administrator rights: needs the typed email and your password. */
function involvesAdmin(change: RoleChange): boolean {
  return change.user.role === "admin" || change.to === "admin";
}

function People() {
  const { api } = useAuth();
  const me = useMe();
  const users = useQuery("admin-users", () => api.listUsers());
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [invite, setInvite] = useState<InviteResult | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [roleChange, setRoleChange] = useState<RoleChange | null>(null);
  const changes = useQuery("admin-changes", () => api.adminChanges());
  const activeAdmins = (users.data ?? []).filter(
    (u) => u.role === "admin" && u.status !== "switched_off",
  ).length;

  async function act(
    userId: string,
    work: () => Promise<unknown>,
    failure: string,
  ) {
    setSaving(userId);
    setError(null);
    try {
      await work();
      await Promise.all([users.refresh(), changes.refresh()]);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : failure);
    } finally {
      setSaving(null);
    }
  }

  /** Called by the confirmation dialog; throws so the dialog can show what went wrong. */
  async function applyRoleChange({ user, to }: RoleChange, password?: string) {
    setSaving(user.user_id);
    setError(null);
    try {
      await api.changeRole(user.user_id, to, password);
      setRoleChange(null);
      await Promise.all([users.refresh(), changes.refresh()]);
    } finally {
      setSaving(null);
    }
  }

  const resend = (u: UserAccount, delivery: InviteDelivery) =>
    act(
      u.user_id,
      async () => setInvite(await api.resendInvite(u.user_id, delivery, welcomeUrl())),
      "Couldn't send the invitation again.",
    );

  async function confirmPending() {
    if (!pending) return;
    const { kind, user } = pending;
    setPending(null);
    if (kind === "switch_off")
      await act(user.user_id, () => api.switchOffUser(user.user_id), "Couldn't switch it off.");
    else await act(user.user_id, () => api.removeInvitation(user.user_id), "Couldn't remove the invitation.");
  }

  return (
    <section aria-labelledby="people-heading" className="space-y-4">
      <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-start">
        <div className="max-w-md">
          <h2 id="people-heading" className="text-lg font-semibold tracking-tight">
            People &amp; roles
          </h2>
          <p className="text-sm text-pretty text-muted-foreground">
            Invitations send a one-time link to set a password on /welcome, valid for 24 hours. The last active
            administrator is protected.
          </p>
        </div>
        <InviteForm
          onInvited={async (result) => {
            setInvite(result);
            await users.refresh();
          }}
        />
      </div>

      {invite ? <InvitationSent result={invite} onDone={() => setInvite(null)} /> : null}
      {error ? (
        <Alert tone="danger" title="That didn't work">
          {error}
        </Alert>
      ) : null}

      {users.error ? (
        <Alert tone="danger" title="Couldn't load the accounts">
          {users.error}
        </Alert>
      ) : !users.data ? (
        <p className="text-sm text-muted-foreground" role="status">
          Loading…
        </p>
      ) : users.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">No accounts yet.</p>
      ) : (
        <div className={TABLE_BOX}>
          <table className="w-full min-w-3xl text-left text-sm" aria-label="People">
            <thead className={HEAD}>
              <tr>
                <th scope="col" className={TH}>Person</th>
                <th scope="col" className={TH}>Role</th>
                <th scope="col" className={TH}>Channels</th>
                <th scope="col" className={TH}>Account</th>
                <th scope="col" className={TH}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {users.data.map((u) => {
                const self = u.user_id === me.user_id;
                const name = personName(u);
                const status = STATUS[u.status ?? "active"];
                const lastAdmin = u.role === "admin" && u.status !== "switched_off" && activeAdmins <= 1;
                const off = u.status === "switched_off";
                return (
                  <tr key={u.user_id} aria-label={name} className={off ? "text-muted-foreground" : undefined}>
                    <td className={TD}>
                      <span className="font-semibold">{name}</span>
                      {self ? <span className="ml-1 text-xs text-muted-foreground">(you)</span> : null}
                      {u.display_name && u.email ? (
                        <span className="mt-0.5 block font-mono text-xs text-muted-foreground">{u.email}</span>
                      ) : null}
                    </td>
                    <td className={TD}>
                      <span title={ROLES.find((r) => r.value === u.role)?.help}>
                        <Badge tone={ROLE_TONE[u.role]}>{ROLE_LABEL[u.role]}</Badge>
                      </span>
                    </td>
                    <td className={cn(TD, "font-mono text-xs whitespace-nowrap", !(u.channels ?? []).length && "text-muted-foreground")}>
                      {channelsText(u)}
                    </td>
                    <td className={TD}>
                      <Badge tone={status.tone}>
                        {lastAdmin ? "Active (protected)" : u.status === "invited" && u.link_opened ? "Invited · link opened" : status.label}
                      </Badge>
                      <span className="mt-1 block text-xs text-muted-foreground">{statusDetail(u)}</span>
                    </td>
                    <td className={cn(TD, "text-right")}>
                      {self || lastAdmin ? null : (
                        <ManageMenu
                          user={u}
                          name={name}
                          busy={saving === u.user_id}
                          onRole={(to) => setRoleChange({ user: u, to })}
                          onResend={(delivery) => void resend(u, delivery)}
                          onRemove={() => setPending({ kind: "remove", user: u })}
                          onSwitchOff={() => setPending({ kind: "switch_off", user: u })}
                          onSwitchOn={() =>
                            void act(u.user_id, () => api.switchOnUser(u.user_id), "Couldn't switch it back on.")
                          }
                        />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <AdminChanges changes={changes.data} error={changes.error} />

      {roleChange ? (
        <RoleChangeDialog
          change={roleChange}
          onConfirm={(password) => applyRoleChange(roleChange, password)}
          onCancel={() => setRoleChange(null)}
        />
      ) : null}
      {pending ? (
        <ConfirmDialog
          open
          destructive
          title={
            pending.kind === "remove"
              ? `Remove the invitation for ${personName(pending.user)}?`
              : `Switch off ${personName(pending.user)}?`
          }
          confirmLabel={pending.kind === "remove" ? "Remove invitation" : "Switch off"}
          onConfirm={() => void confirmPending()}
          onCancel={() => setPending(null)}
        >
          {pending.kind === "remove"
            ? "Their invitation link stops working and the account is deleted. You can invite them again later."
            : "They can't sign in, and anything they have open stops working on their next action. Their name stays on incidents and the timeline. You can switch them back on at any time."}
        </ConfirmDialog>
      ) : null}
    </section>
  );
}

const ITEM = "flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 outline-none data-[highlighted]:bg-muted";
const DANGER_ITEM = "flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-destructive outline-none data-[highlighted]:bg-destructive/10";

/** Everything you can do to one person: change role, and the actions their account state allows. */
function ManageMenu({
  user: u,
  name,
  busy,
  onRole,
  onResend,
  onRemove,
  onSwitchOff,
  onSwitchOn,
}: {
  user: UserAccount;
  name: string;
  busy: boolean;
  onRole: (to: Role) => void;
  onResend: (delivery: InviteDelivery) => void;
  onRemove: () => void;
  onSwitchOff: () => void;
  onSwitchOn: () => void;
}) {
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label={`Manage ${name}`}
        disabled={busy}
        className="group inline-flex h-8 items-center gap-1 rounded-md border bg-card px-2.5 text-sm font-medium transition-colors hover:bg-muted disabled:opacity-50 data-[popup-open]:bg-muted"
      >
        {busy ? "Saving…" : "Manage"}
        <ChevronDown className="size-3.5 text-muted-foreground transition-transform group-data-[popup-open]:rotate-180" aria-hidden />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={4} align="end" className="z-50">
          <Menu.Popup className="min-w-52 rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md outline-none">
            {ROLES.filter((r) => r.value !== u.role).map((r) => (
              <Menu.Item key={r.value} className={ITEM} onClick={() => onRole(r.value)}>
                Make {r.value === "admin" ? "administrator" : r.label.toLowerCase()}
              </Menu.Item>
            ))}
            <Menu.Separator className="my-1 h-px bg-border" />
            {u.status === "invited" ? (
              <>
                <Menu.Item className={ITEM} onClick={() => onResend("email")}>
                  Email the invitation again
                </Menu.Item>
                <Menu.Item className={ITEM} onClick={() => onResend("link")}>
                  Get a new link
                </Menu.Item>
                <Menu.Item className={DANGER_ITEM} onClick={onRemove}>
                  Remove invitation
                </Menu.Item>
              </>
            ) : u.status === "switched_off" ? (
              <Menu.Item className={ITEM} onClick={onSwitchOn}>
                Switch back on
              </Menu.Item>
            ) : (
              <Menu.Item className={DANGER_ITEM} onClick={onSwitchOff}>
                Switch off
              </Menu.Item>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

function RoleChangeDialog({
  change,
  onConfirm,
  onCancel,
}: {
  change: RoleChange;
  onConfirm: (password?: string) => Promise<void>;
  onCancel: () => void;
}) {
  const { user, to } = change;
  const serious = involvesAdmin(change);
  const name = personName(user);
  // Type the email (or, without one, the name) to confirm a change to administrator rights.
  const expected = (user.email ?? name).trim().toLowerCase();
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const ready =
    !serious ||
    (typed.trim().toLowerCase() === expected && password.length > 0);

  async function confirm() {
    if (!ready || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onConfirm(serious ? password : undefined);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.detail : "Couldn't change the role.",
      );
      setPassword("");
    } finally {
      setSaving(false);
    }
  }

  const title = serious
    ? to === "admin"
      ? `Make ${name} an administrator?`
      : `Take away ${name}'s administrator rights?`
    : `Change ${name}'s role to ${ROLE_LABEL[to]}?`;

  return (
    <ConfirmDialog
      open
      destructive={serious}
      title={title}
      confirmLabel={
        saving
          ? "Changing…"
          : serious
            ? to === "admin"
              ? "Make administrator"
              : "Change role"
            : "Change role"
      }
      confirmDisabled={!ready || saving}
      onConfirm={() => void confirm()}
      onCancel={onCancel}
    >
      <div className="space-y-3">
        <p>
          {ROLE_LABEL[user.role]} →{" "}
          <span className="font-medium text-foreground">{ROLE_LABEL[to]}</span>:{" "}
          {ROLES.find((r) => r.value === to)?.help}. It takes effect on their
          next action.
        </p>
        {serious ? (
          <>
            <p>
              {to === "admin"
                ? "Administrators can add and switch off people, change anyone's role, create keys and change triage. "
                : "They lose access to people, keys and triage setup. "}
              Every administrator is told about this change.
            </p>
            <Field
              label={`Type ${user.email ? "their email" : "their name"} to confirm`}
              htmlFor="confirm-who"
            >
              <Input
                id="confirm-who"
                autoComplete="off"
                placeholder={user.email ?? name}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
              />
            </Field>
            <Field
              label="Your password"
              htmlFor="confirm-password"
              hint="Needed for any change to administrator rights"
            >
              <Input
                id="confirm-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void confirm();
                }}
              />
            </Field>
          </>
        ) : null}
        {error ? <Alert tone="danger">{error}</Alert> : null}
      </div>
    </ConfirmDialog>
  );
}

const CHANGE_TEXT: Record<
  AdminChange["event_type"],
  (c: AdminChange) => string
> = {
  "user.role_changed": (c) =>
    c.to === "admin"
      ? "made an administrator"
      : `no longer an administrator (now ${c.to ? ROLE_LABEL[c.to].toLowerCase() : "another role"})`,
  "user.invited": () => "invited as an administrator",
  "user.disabled": () => "administrator switched off",
  "user.enabled": () => "administrator switched back on",
  "user.removed": () => "administrator invitation removed",
};

function AdminChanges({
  changes,
  error,
}: {
  changes: AdminChange[] | undefined;
  error: string | null;
}) {
  if (error || !changes || changes.length === 0) return null;
  return (
    <div className="rounded-xl border bg-card px-4 py-3 shadow-xs">
      <h3 className="text-sm font-semibold">Administrator changes</h3>
      <p className="text-xs text-muted-foreground">
        Who gained or lost administrator rights in the last 30 days. Check
        anything you didn&apos;t expect.
      </p>
      <ul className="mt-2 space-y-1 text-sm" aria-label="Administrator changes">
        {changes.map((c) => (
          <li key={`${c.occurred_at}-${c.event_type}-${c.user_id}`}>
            <span className="font-medium">{c.email ?? c.user_id}</span>{" "}
            {CHANGE_TEXT[c.event_type](c)}
            <span className="text-xs text-muted-foreground">
              {" "}
              · {formatDateTime(c.occurred_at)} by {c.actor}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function InviteForm({ onInvited }: { onInvited: (r: InviteResult) => void | Promise<void> }) {
  const { api } = useAuth();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("responder");
  const [asLink, setAsLink] = useState(false);
  const [password, setPassword] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = email.trim();
    const bad = !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(trimmed);
    setEmailError(bad ? "Enter an email address, e.g. name@company.com." : null);
    if (bad) return;
    if (role === "admin" && !password) {
      setError("Type your password to invite an administrator.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await api.inviteUser(
        {
          email: trimmed,
          role,
          delivery: asLink ? "link" : "email",
          ...(name.trim() ? { display_name: name.trim() } : {}),
          ...(role === "admin" ? { password } : {}),
        },
        welcomeUrl(),
      );
      setEmail("");
      setName("");
      setPassword("");
      setRole("responder");
      setAsLink(false);
      await onInvited(result);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't add the person.");
      setPassword("");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      aria-label="Invite a person"
      className="flex w-full flex-col gap-2 lg:w-auto lg:shrink-0 lg:items-end"
      onSubmit={(e) => void submit(e)}
      noValidate
    >
      <div className="flex w-full flex-wrap items-center gap-2 lg:flex-nowrap lg:justify-end">
        <Input
          type="email"
          aria-label="Email"
          placeholder="colleague@company.com"
          className="w-full sm:w-52"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-invalid={!!emailError}
          aria-describedby={emailError ? "invite-email-error" : undefined}
        />
        <Input
          aria-label="Name (optional)"
          placeholder="Name (optional)"
          className="w-full sm:w-36"
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Select aria-label="Role" className="w-full sm:w-36" value={role} onChange={(e) => setRole(e.target.value as Role)}>
          {ROLES.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </Select>
        <Button type="submit" disabled={saving}>
          {saving ? "Inviting…" : "Invite person"}
        </Button>
      </div>
      {emailError ? (
        <p id="invite-email-error" className="text-xs text-destructive">
          {emailError}
        </p>
      ) : null}
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <input type="checkbox" checked={asLink} onChange={(e) => setAsLink(e.target.checked)} />
        Give me a link to pass on instead of emailing it
      </label>
      {role === "admin" ? (
        <div className="w-full space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm sm:max-w-md dark:border-amber-900 dark:bg-amber-950/40">
          <p>
            Administrators can add and switch off people, change roles, create keys and change triage. Every
            administrator is told when one is invited.
          </p>
          <Field label="Your password" htmlFor="invite-password" hint="Needed to invite an administrator">
            <Input
              id="invite-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
        </div>
      ) : null}
      {error ? (
        <Alert tone="danger" className="w-full sm:max-w-md">
          {error}
        </Alert>
      ) : null}
    </form>
  );
}

function InvitationSent({ result, onDone }: { result: InviteResult; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const who = personName(result.user);

  async function copy() {
    try {
      await navigator.clipboard.writeText(result.link ?? "");
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  if (result.delivered_by === "email") {
    return (
      <Alert tone="success" title={`Invitation emailed to ${result.user.email ?? who}`}>
        They choose a password from the link in the email. It is valid for 24 hours; if it doesn&apos;t arrive, use
        &quot;Get a new link&quot; in their Manage menu.
        <Button variant="outline" size="sm" className="mt-2 block" onClick={onDone}>
          OK
        </Button>
      </Alert>
    );
  }
  return (
    <Alert tone={result.email_error ? "warning" : "success"} title={`Invitation link for ${who}`}>
      {result.email_error ? (
        <p>The email couldn&apos;t be sent ({result.email_error}), so here is the link to pass on yourself.</p>
      ) : null}
      <p className="font-medium">Copy it now: it is shown only once, and works once, for 24 hours.</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <code className="rounded-md border bg-background px-2 py-1 font-mono text-xs break-all text-foreground">
          {result.link}
        </code>
        <Button variant="outline" size="sm" onClick={() => void copy()}>
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <p className="mt-2 text-xs">
        Send it only to {result.user.email ?? who}: anyone with the link can set the password. A new link replaces this
        one.
      </p>
      <Button variant="outline" size="sm" className="mt-3" onClick={onDone}>
        I&apos;ve passed it on
      </Button>
    </Alert>
  );
}

// --- monitoring-tool keys --------------------------------------------------------

function ApiKeys() {
  const { api } = useAuth();
  const keys = useQuery("admin-api-keys", () => api.listApiKeys());
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<ApiKeyCreated | null>(null);

  return (
    <section aria-labelledby="keys-heading" className="space-y-4">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
        <div className="max-w-xl">
          <h2 id="keys-heading" className="text-lg font-semibold tracking-tight">
            Monitoring-tool API keys
          </h2>
          <p className="text-sm text-pretty text-muted-foreground">
            New keys are shown once with their webhook address (
            <span className="font-mono text-xs">/alerts/webhooks/…</span>) and can be revoked anytime. Revoke a key
            the moment it may have leaked.
          </p>
        </div>
        <Button variant="outline" className="self-start" onClick={() => setCreating(true)}>
          <KeyRound aria-hidden />
          Create API key
        </Button>
      </div>

      {created ? <NewKey apiKey={created} onDone={() => setCreated(null)} /> : null}

      {keys.error ? (
        <Alert tone="danger" title="Couldn't load the keys">
          {keys.error}
        </Alert>
      ) : !keys.data ? (
        <p className="text-sm text-muted-foreground" role="status">
          Loading…
        </p>
      ) : (
        <div className={TABLE_BOX}>
          <table className="w-full min-w-2xl text-left text-sm" aria-label="API keys">
            <thead className={HEAD}>
              <tr>
                <th scope="col" className={TH}>Key name</th>
                <th scope="col" className={TH}>Prefix</th>
                <th scope="col" className={TH}>Last alert received</th>
                <th scope="col" className={cn(TH, "text-right")}>Action</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {keys.data.map((k) => (
                <KeyRow key={k.id} apiKey={k} onChanged={() => void keys.refresh()} />
              ))}
              {!keys.data.length ? (
                <tr>
                  <td colSpan={4} className="px-4 py-8 text-center text-muted-foreground">
                    No keys yet.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      )}

      {creating ? (
        <CreateKeyDialog
          onCancel={() => setCreating(false)}
          onCreated={async (key) => {
            setCreating(false);
            setCreated(key);
            await keys.refresh();
          }}
        />
      ) : null}
    </section>
  );
}

function CreateKeyDialog({
  onCancel,
  onCreated,
}: {
  onCancel: () => void;
  onCreated: (key: ApiKeyCreated) => void | Promise<void>;
}) {
  const { api } = useAuth();
  const [name, setName] = useState("");
  const [source, setSource] = useState<AlertSourceName | "">("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function create() {
    if (saving) return;
    const trimmed = name.trim();
    const problem = !trimmed
      ? "Give the key a name, e.g. the tool and environment."
      : trimmed.length > 100
        ? "Keep the name under 100 characters."
        : null;
    setNameError(problem);
    if (problem) return;
    setSaving(true);
    setError(null);
    try {
      await onCreated(await api.createApiKey(trimmed, source || null));
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't create the key.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <ConfirmDialog
      open
      title="Create an API key"
      confirmLabel={saving ? "Creating…" : "Create key"}
      confirmDisabled={saving}
      onConfirm={() => void create()}
      onCancel={onCancel}
    >
      <div className="space-y-3">
        <p>Each monitoring tool sends alerts with its own secret key.</p>
        <Field label="Name" htmlFor="key-name" error={nameError}>
          <Input
            id="key-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void create();
            }}
            placeholder="e.g. Grafana production"
            aria-invalid={!!nameError}
          />
        </Field>
        <Field label="Monitoring tool" htmlFor="key-source">
          <Select id="key-source" value={source} onChange={(e) => setSource(e.target.value as AlertSourceName | "")}>
            <option value="">Any tool</option>
            {ALERT_SOURCES.map((s) => (
              <option key={s} value={s}>
                {humanize(s)}
              </option>
            ))}
          </Select>
        </Field>
        {error ? (
          <Alert tone="danger" title="Couldn't create the key">
            {error}
          </Alert>
        ) : null}
      </div>
    </ConfirmDialog>
  );
}

function KeyRow({ apiKey: k, onChanged }: { apiKey: ApiKey; onChanged: () => void }) {
  const { api } = useAuth();
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = useCallback(() => setConfirming(false), []);

  async function revoke() {
    setConfirming(false);
    setSaving(true);
    setError(null);
    try {
      await api.revokeApiKey(k.id);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't revoke the key.");
    } finally {
      setSaving(false);
    }
  }

  const revoked = !!k.revoked_at;
  return (
    <tr className={revoked ? "text-muted-foreground" : undefined}>
      <td className={TD} title={`Created ${formatDateTime(k.created_at)} by ${k.created_by}`}>
        <span className={cn("block", !revoked && "font-medium")}>{k.name}</span>
        <span className="block text-xs text-muted-foreground">{k.source ? humanize(k.source) : "Any tool"}</span>
        {revoked ? (
          <span className="block text-xs">
            Revoked {formatDateTime(k.revoked_at)}
            {k.revoked_by ? ` by ${k.revoked_by}` : ""}
          </span>
        ) : null}
        {error ? (
          <span role="alert" className="block text-xs text-destructive">
            {error}
          </span>
        ) : null}
      </td>
      <td className={cn(TD, "font-mono text-[13px] whitespace-nowrap text-muted-foreground")}>{k.key_prefix}••••</td>
      <td className={cn(TD, "font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums")}>
        {k.last_used_at ? formatDateTime(k.last_used_at) : "Never"}
      </td>
      <td className={cn(TD, "text-right")}>
        {revoked ? (
          <span className="text-xs font-semibold">Revoked</span>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            disabled={saving}
            onClick={() => setConfirming(true)}
          >
            {saving ? "Revoking…" : "Revoke"}
          </Button>
        )}
        <ConfirmDialog
          open={confirming}
          title={`Revoke "${k.name}"?`}
          confirmLabel="Yes, revoke it"
          cancelLabel="Keep it"
          destructive
          onCancel={cancel}
          onConfirm={() => void revoke()}
        >
          Alerts sent with this key are refused straight away. A revoked key can&apos;t be turned back on; create a new
          one instead.
        </ConfirmDialog>
      </td>
    </tr>
  );
}

function NewKey({ apiKey, onDone }: { apiKey: ApiKeyCreated; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const sources = apiKey.source ? [apiKey.source] : [...ALERT_SOURCES];

  async function copy() {
    try {
      await navigator.clipboard.writeText(apiKey.key);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <Alert tone="success" title={`Key "${apiKey.name}" created`}>
      <p className="font-medium">Copy it now: it is shown only once.</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <code className="rounded-md border bg-background px-2 py-1 font-mono text-xs break-all text-foreground">
          {apiKey.key}
        </code>
        <Button variant="outline" size="sm" onClick={() => void copy()}>
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <p className="mt-3">Set it up in the monitoring tool:</p>
      <ul className="mt-1 space-y-1">
        {sources.map((s) => (
          <li key={s}>
            <span className="font-medium">{humanize(s)}</span>: send to{" "}
            <code className="font-mono text-xs break-all">{webhookUrl(s)}</code>
            <span className="block text-xs">{KEY_HEADER_HELP[s]}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs">More detail: docs/alert-intake.md.</p>
      <Button variant="outline" size="sm" className="mt-3" onClick={onDone}>
        I&apos;ve saved it
      </Button>
    </Alert>
  );
}
