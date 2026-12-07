"use client";

// Administration (FR-47): who has which role, and the secret keys monitoring
// tools use to send alerts. Administrators only; the backend checks the role
// on every call and records every change on the audit log.

import { Check, Copy } from "lucide-react";
import { useCallback, useState } from "react";

import { AdminOnly } from "@/components/admin-only";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Input, Select } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth, useMe } from "@/lib/auth";
import { formatDateTime, humanize } from "@/lib/format";
import { ALERT_SOURCES, type AlertSourceName, type ApiKey, type ApiKeyCreated, type Role } from "@/lib/types";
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
          <h1 className="text-2xl font-semibold tracking-tight">Admin</h1>
          <p className="text-sm text-muted-foreground">People and their roles, and the keys monitoring tools use.</p>
        </div>
        <People />
        <ApiKeys />
      </div>
    </AdminOnly>
  );
}

// --- people and roles ----------------------------------------------------------

function People() {
  const { api } = useAuth();
  const me = useMe();
  const users = useQuery("admin-users", () => api.listUsers());
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function change(userId: string, role: Role) {
    setSaving(userId);
    setError(null);
    try {
      await api.changeRole(userId, role);
      await users.refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't change the role.");
    } finally {
      setSaving(null);
    }
  }

  return (
    <Card>
      <CardHeader
        title="People"
        description="Accounts are created in Supabase (Authentication → Add user) and start as viewers. A role change applies on the person's next action."
      />
      <CardBody className="space-y-3">
        <ul className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-3">
          {ROLES.map((r) => (
            <li key={r.value}>
              <span className="font-medium text-foreground">{r.label}</span>: {r.help}
            </li>
          ))}
        </ul>
        {error ? (
          <Alert tone="danger" title="Couldn't change the role">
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
            <table className="w-full min-w-xl text-left text-sm">
              <thead className="text-xs text-muted-foreground">
                <tr className="border-b">
                  <th className="py-2 pr-4 font-medium">Person</th>
                  <th className="py-2 pr-4 font-medium">Role</th>
                  <th className="py-2 font-medium">Last changed</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {users.data.map((u) => {
                  const self = u.user_id === me.user_id;
                  const name = u.email ?? u.user_id;
                  return (
                    <tr key={u.user_id}>
                      <td className="py-2 pr-4">
                        {name}
                        {self ? <span className="ml-1 text-xs text-muted-foreground">(you)</span> : null}
                      </td>
                      <td className="py-2 pr-4">
                        <Select
                          aria-label={`Role for ${name}`}
                          className="h-8 w-40"
                          value={u.role}
                          disabled={self || saving === u.user_id}
                          title={self ? "Ask another administrator to change your own role" : undefined}
                          onChange={(e) => void change(u.user_id, e.target.value as Role)}
                        >
                          {ROLES.map((r) => (
                            <option key={r.value} value={r.value}>
                              {r.label}
                            </option>
                          ))}
                        </Select>
                      </td>
                      <td className="py-2 text-xs text-muted-foreground">
                        {u.updated_at ? formatDateTime(u.updated_at) : "—"}
                        {u.updated_by ? ` by ${u.updated_by}` : ""}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardBody>
    </Card>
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
    setNameError(!trimmed ? "Give the key a name, e.g. the tool and environment." : trimmed.length > 100 ? "Keep the name under 100 characters." : null);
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

        <form className="grid gap-3 sm:grid-cols-[1fr_14rem_auto] sm:items-end" onSubmit={(e) => void create(e)} noValidate>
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
              <thead className="text-xs text-muted-foreground">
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
          Alerts sent with this key are refused straight away. A revoked key can&apos;t be turned back on; create
          a new one instead.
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
