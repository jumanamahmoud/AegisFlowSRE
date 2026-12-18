"use client";

// Administration (FR-47, FR-55): who can sign in and with which role, and the secret keys monitoring
// tools use to send alerts. Administrators only; the backend checks the role
// on every call and records every change on the audit log.

import { Check, Copy, UserPlus } from "lucide-react";
import { useCallback, useState } from "react";

import { AdminOnly } from "@/components/admin-only";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Input, Select } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth, useMe } from "@/lib/auth";
import { formatDateTime, humanize } from "@/lib/format";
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
      <div className="space-y-5">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Admin</h1>
          <p className="text-sm text-muted-foreground">People and their roles, and the keys monitoring tools use.</p>
        </div>
        <People />
        <ApiKeys />
      </div>
    </AdminOnly>
  );
}

// --- people and roles (FR-47, FR-55) ----------------------------------------------

/** The dashboard's set-password page, where an invitation link lands. */
function welcomeUrl(): string {
  return `${window.location.origin}/welcome`;
}

const STATUS: Record<AccountStatus, { label: string; tone: "success" | "warning" | "neutral" }> = {
  active: { label: "Active", tone: "success" },
  invited: { label: "Invited", tone: "warning" },
  switched_off: { label: "Switched off", tone: "neutral" },
};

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
  const [adding, setAdding] = useState(false);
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
    <Card>
      <CardHeader
        title="People"
        description="Who can sign in, and what each person may do. Add people here; they set their own password from the invitation."
      />
      <CardBody className="space-y-3">
        <ul className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-3">
          {ROLES.map((r) => (
            <li key={r.value}>
              <span className="font-medium text-foreground">{r.label}</span>: {r.help}
            </li>
          ))}
        </ul>

        {invite ? <InvitationSent result={invite} onDone={() => setInvite(null)} /> : null}

        {adding ? (
          <AddPerson
            onCancel={() => setAdding(false)}
            onAdded={async (result) => {
              setAdding(false);
              setInvite(result);
              await users.refresh();
            }}
          />
        ) : (
          <div className="flex justify-end">
            <Button size="sm" onClick={() => setAdding(true)}>
              <UserPlus aria-hidden />
              Add a person
            </Button>
          </div>
        )}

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
          <div className="overflow-x-auto">
            <table className="w-full min-w-3xl text-left text-sm">
              <thead className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <tr className="border-b">
                  <th className="py-2 pr-4 font-medium">Person</th>
                  <th className="py-2 pr-4 font-medium">Role</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  <th className="py-2 font-medium">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y align-top">
                {users.data.map((u) => {
                  const self = u.user_id === me.user_id;
                  const name = personName(u);
                  const status = STATUS[u.status ?? "active"];
                  const lastAdmin = u.role === "admin" && u.status !== "switched_off" && activeAdmins <= 1;
                  const busy = saving === u.user_id;
                  return (
                    <tr key={u.user_id} aria-label={name}>
                      <td className="py-2 pr-4">
                        <span className="font-medium">{name}</span>
                        {self ? <span className="ml-1 text-xs text-muted-foreground">(you)</span> : null}
                        {u.display_name && u.email ? (
                          <span className="block text-xs text-muted-foreground">{u.email}</span>
                        ) : null}
                      </td>
                      <td className="py-2 pr-4">
                        <Select
                          aria-label={`Role for ${name}`}
                          className="h-8 w-40"
                          value={u.role}
                          disabled={self || busy || lastAdmin}
                          title={
                            self
                              ? "Ask another administrator to change your own role"
                              : lastAdmin
                                ? "The last active administrator can't be changed"
                                : undefined
                          }
                          onChange={(e) =>
                            setRoleChange({
                              user: u,
                              to: e.target.value as Role,
                            })
                          }
                        >
                          {ROLES.map((r) => (
                            <option key={r.value} value={r.value}>
                              {r.label}
                            </option>
                          ))}
                        </Select>
                      </td>
                      <td className="py-2 pr-4 text-xs text-muted-foreground">
                        <Badge tone={status.tone}>{status.label}</Badge>
                        <span className="mt-1 block">
                          {u.status === "invited" && u.link_opened
                            ? "Opened the link but hasn't chosen a password: send a new invitation"
                            : u.status === "invited"
                              ? `Invited ${u.invited_at ? formatDateTime(u.invited_at) : ""}${u.invited_by ? ` by ${u.invited_by}` : ""}`
                              : u.status === "switched_off"
                                ? `Since ${u.disabled_at ? formatDateTime(u.disabled_at) : "—"}${u.disabled_by ? ` by ${u.disabled_by}` : ""}`
                                : u.last_sign_in_at
                                  ? `Last signed in ${formatDateTime(u.last_sign_in_at)}`
                                  : "Hasn't signed in yet"}
                        </span>
                      </td>
                      <td className="py-2">
                        {self ? null : (
                          <span className="flex flex-wrap justify-end gap-1">
                            {u.status === "invited" ? (
                              <>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={busy}
                                  title="Sends the invitation email again. At most one every 10 minutes and 5 a day per address."
                                  onClick={() => void resend(u, "email")}
                                >
                                  Email again
                                </Button>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={busy}
                                  onClick={() => void resend(u, "link")}
                                >
                                  Get a link
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={busy}
                                  onClick={() => setPending({ kind: "remove", user: u })}
                                >
                                  Remove
                                </Button>
                              </>
                            ) : u.status === "switched_off" ? (
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={busy}
                                onClick={() =>
                                  void act(u.user_id, () => api.switchOnUser(u.user_id), "Couldn't switch it back on.")
                                }
                              >
                                Switch back on
                              </Button>
                            ) : (
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={busy || lastAdmin}
                                title={lastAdmin ? "The last active administrator can't be switched off" : undefined}
                                onClick={() => setPending({ kind: "switch_off", user: u })}
                              >
                                Switch off
                              </Button>
                            )}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardBody>
      {roleChange ? (
        <RoleChangeDialog
          change={roleChange}
          onConfirm={(password) => applyRoleChange(roleChange, password)}
          onCancel={() => setRoleChange(null)}
        />
      ) : null}
      <AdminChanges changes={changes.data} error={changes.error} />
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
    </Card>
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
    <CardBody className="border-t">
      <h3 className="text-sm font-medium">Administrator changes</h3>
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
    </CardBody>
  );
}

function AddPerson({
  onCancel,
  onAdded,
}: {
  onCancel: () => void;
  onAdded: (r: InviteResult) => void | Promise<void>;
}) {
  const { api } = useAuth();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("responder");
  const [delivery, setDelivery] = useState<InviteDelivery>("email");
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
          delivery,
          ...(name.trim() ? { display_name: name.trim() } : {}),
          ...(role === "admin" ? { password } : {}),
        },
        welcomeUrl(),
      );
      await onAdded(result);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.detail : "Couldn't add the person.",
      );
      setPassword("");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      aria-label="Add a person"
      className="space-y-3 rounded-lg border p-4"
      onSubmit={(e) => void submit(e)}
      noValidate
    >
      <h3 className="text-sm font-medium">Add a person</h3>
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Email" htmlFor="invite-email" error={emailError}>
          <Input
            id="invite-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={!!emailError}
            autoFocus
          />
        </Field>
        <Field label="Name (optional)" htmlFor="invite-name" hint="Shown instead of the email">
          <Input id="invite-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Role" htmlFor="invite-role">
          <Select id="invite-role" value={role} onChange={(e) => setRole(e.target.value as Role)}>
            {ROLES.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {role === "admin" ? (
        <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-900 dark:bg-amber-950/40">
          <p>
            Administrators can add and switch off people, change roles, create
            keys and change triage. Every administrator is told when one is
            invited.
          </p>
          <Field
            label="Your password"
            htmlFor="invite-password"
            hint="Needed to invite an administrator"
          >
            <Input
              id="invite-password"
              type="password"
              autoComplete="current-password"
              className="max-w-xs"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
        </div>
      ) : null}
      <fieldset className="space-y-1 text-sm">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">Send the invitation</legend>
        <label className="flex items-center gap-2">
          <input type="radio" name="delivery" checked={delivery === "email"} onChange={() => setDelivery("email")} />
          By email (if the email can&apos;t be sent, you get a link to pass on instead)
        </label>
        <label className="flex items-center gap-2">
          <input type="radio" name="delivery" checked={delivery === "link"} onChange={() => setDelivery("link")} />
          Give me a link to pass on myself
        </label>
      </fieldset>
      <p className="text-xs text-muted-foreground">
        The invitation is valid for 24 hours. The person chooses their own password; you never see it.
      </p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={saving}>
          {saving ? "Adding…" : "Add and invite"}
        </Button>
      </div>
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
        &quot;Get a link&quot; on their row.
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
  const [name, setName] = useState("");
  const [source, setSource] = useState<AlertSourceName | "">("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ApiKeyCreated | null>(null);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    setNameError(
      !trimmed
        ? "Give the key a name, e.g. the tool and environment."
        : trimmed.length > 100
          ? "Keep the name under 100 characters."
          : null,
    );
    if (!trimmed || trimmed.length > 100) return;
    setSaving(true);
    setError(null);
    try {
      const key = await api.createApiKey(trimmed, source || null);
      setCreated(key);
      setName("");
      await keys.refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't create the key.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader
        title="Monitoring-tool keys"
        description="Each monitoring tool sends alerts with its own secret key. Revoke a key the moment it may have leaked."
      />
      <CardBody className="space-y-4">
        {created ? <NewKey apiKey={created} onDone={() => setCreated(null)} /> : null}

        <form
          className="grid gap-3 sm:grid-cols-[1fr_14rem_auto] sm:items-end"
          onSubmit={(e) => void create(e)}
          noValidate
        >
          <Field label="Name" htmlFor="key-name" error={nameError}>
            <Input
              id="key-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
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
          <Button type="submit" disabled={saving} className="sm:mb-px">
            {saving ? "Creating…" : "Create key"}
          </Button>
        </form>
        {error ? (
          <Alert tone="danger" title="Couldn't create the key">
            {error}
          </Alert>
        ) : null}

        {keys.error ? (
          <Alert tone="danger" title="Couldn't load the keys">
            {keys.error}
          </Alert>
        ) : !keys.data ? (
          <p className="text-sm text-muted-foreground" role="status">
            Loading…
          </p>
        ) : keys.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">No keys yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-2xl text-left text-sm">
              <thead className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <tr className="border-b">
                  <th className="py-2 pr-4 font-medium">Name</th>
                  <th className="py-2 pr-4 font-medium">Tool</th>
                  <th className="py-2 pr-4 font-medium">Starts with</th>
                  <th className="py-2 pr-4 font-medium">Created</th>
                  <th className="py-2 pr-4 font-medium">Last used</th>
                  <th className="py-2 font-medium">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y align-top">
                {keys.data.map((k) => (
                  <KeyRow key={k.id} apiKey={k} onChanged={() => void keys.refresh()} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardBody>
    </Card>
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
      <td className="py-2 pr-4">
        {k.name}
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
      <td className="py-2 pr-4">{k.source ? humanize(k.source) : "Any tool"}</td>
      <td className="py-2 pr-4 font-mono text-xs">{k.key_prefix}…</td>
      <td className="py-2 pr-4 text-xs">
        {formatDateTime(k.created_at)}
        <span className="block text-muted-foreground">by {k.created_by}</span>
      </td>
      <td className="py-2 pr-4 text-xs">{k.last_used_at ? formatDateTime(k.last_used_at) : "Never"}</td>
      <td className="py-2 text-right">
        {revoked ? null : (
          <Button variant="destructive" size="sm" disabled={saving} onClick={() => setConfirming(true)}>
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
