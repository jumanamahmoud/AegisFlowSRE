"use client";

// Settings › Actions (FR-24): what may be done to each service from an
// incident, where the request goes, and who has to approve it.

import { useState } from "react";

import { AdminOnly } from "@/components/admin-only";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert, Field, Input, Select } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type { ActionSettings, ActionTestRun, ServiceAction } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

const KIND = { rollback: "Roll back", restart: "Restart" } as const;

export default function ActionSettingsPage() {
  return (
    <AdminOnly>
      <ActionSetup />
    </AdminOnly>
  );
}

function ActionSetup() {
  const { api } = useAuth();
  const setup = useQuery("service-actions", () => api.serviceActions());
  const [adding, setAdding] = useState(false);
  const data = setup.data;
  const problems = { webhook: data?.webhook_problem ?? null, github: data?.github_problem ?? null };
  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">Actions</h2>
        <p className="text-sm text-muted-foreground">
          What a responder may do to a service from an incident. AegisFlow never runs commands itself: it asks your own tool,
          through a signed web request or a GitHub workflow. The setup steps are in docs/actions.md.
        </p>
      </div>
      {setup.error ? <Alert tone="danger" title="Couldn't load the actions">{setup.error}</Alert> : null}
      {!data && !setup.error ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
      {data ? (
        <>
          <Card aria-label="Ways to send">
            <CardHeader title="Ways to send" description="Secrets are set on the server, in backend/.env" />
            <CardBody>
              <ul className="space-y-2 text-sm">
                <Way name="Signed web request" problem={problems.webhook} />
                <Way name="GitHub Actions" problem={problems.github} />
              </ul>
            </CardBody>
          </Card>
          <Card aria-label="Allowed actions">
            <CardHeader
              title="Allowed actions"
              description="Only what is listed here can be asked for"
              action={
                adding ? null : (
                  <Button size="sm" onClick={() => setAdding(true)}>
                    Allow an action
                  </Button>
                )
              }
            />
            <CardBody className="space-y-4">
              {adding ? (
                <ActionForm
                  onDone={(changed) => {
                    setAdding(false);
                    if (changed) void setup.refresh();
                  }}
                />
              ) : null}
              {data.actions.length ? (
                <ul className="divide-y" aria-label="Allowed actions">
                  {data.actions.map((a) => (
                    <ActionRow key={a.id} action={a} onChanged={() => void setup.refresh()} />
                  ))}
                </ul>
              ) : adding ? null : (
                <p className="text-sm text-muted-foreground">Nothing is allowed yet, so incidents show no actions.</p>
              )}
            </CardBody>
          </Card>
        </>
      ) : null}
    </div>
  );
}

function Way({ name, problem }: { name: string; problem: string | null }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-2">
      <span>
        <span className="font-medium">{name}</span>
        {problem ? <span className="text-muted-foreground"> · {problem}</span> : null}
      </span>
      <Badge tone={problem ? "neutral" : "success"}>{problem ? "Not set up" : "Ready"}</Badge>
    </li>
  );
}

function ActionRow({ action: a, onChanged }: { action: ServiceAction; onChanged: () => void }) {
  const { api } = useAuth();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<Pick<ActionTestRun, "ok" | "message"> | null>(null);
  const name = `${KIND[a.kind]} ${a.service_id}`;

  async function run() {
    setBusy(true);
    try {
      setTest(await api.testServiceAction(a.id));
    } catch (e) {
      setTest({ ok: false, message: e instanceof ApiError ? e.detail : "The test couldn't run." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="space-y-3 py-4 first:pt-0 last:pb-0" aria-label={name}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 font-medium">
            {name}
            {a.enabled ? null : <Badge>Switched off</Badge>}
          </p>
          <p className="text-sm break-all text-muted-foreground">
            {a.channel === "github" ? `${a.target.repo} · ${a.target.workflow} on ${a.target.ref}` : a.target.url}
          </p>
          <p className="text-sm text-muted-foreground">
            {a.approval === "second" ? "A second responder approves it" : "The responder on the incident confirms it"}
          </p>
        </div>
        {editing ? null : (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run()}>
              {busy ? "Testing…" : "Test"}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
              Change
            </Button>
          </div>
        )}
      </div>
      {test && !editing ? (
        <Alert tone={test.ok ? "success" : "warning"} title={test.ok ? "It answers. Nothing was changed." : "The test didn't pass"}>
          {test.message}
        </Alert>
      ) : null}
      {editing ? (
        <ActionForm
          action={a}
          onDone={(changed) => {
            setEditing(false);
            setTest(null);
            if (changed) onChanged();
          }}
        />
      ) : null}
    </li>
  );
}

function ActionForm({ action, onDone }: { action?: ServiceAction; onDone: (changed: boolean) => void }) {
  const { api } = useAuth();
  const services = useQuery("services", () => api.listServices());
  const [serviceId, setServiceId] = useState(action?.service_id ?? "");
  const [kind, setKind] = useState(action?.kind ?? "rollback");
  const [draft, setDraft] = useState<Required<ActionSettings>>({
    channel: action?.channel ?? "webhook",
    url: action?.target.url ?? "",
    repo: action?.target.repo ?? "",
    workflow: action?.target.workflow ?? "",
    ref: action?.target.ref ?? "main",
    approval: action?.approval ?? "second",
    enabled: action?.enabled ?? true,
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = action?.id ?? "new";
  const set = (change: Partial<ActionSettings>) => setDraft((d) => ({ ...d, ...change }));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    const { url, repo, workflow, ref, ...rest } = draft;
    const settings: ActionSettings = draft.channel === "webhook" ? { ...rest, url } : { ...rest, repo, workflow, ref };
    try {
      if (action) await api.updateServiceAction(action.id, settings);
      else await api.createServiceAction({ service_id: serviceId, kind, ...settings });
      onDone(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't save it.");
      setSaving(false);
    }
  }

  return (
    <form
      className="space-y-4 rounded-lg border bg-muted/30 p-4"
      onSubmit={(e) => void save(e)}
      aria-label={action ? "Change action" : "New action"}
    >
      {action ? null : (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Service" htmlFor={`service-${id}`} error={services.error}>
            <Select id={`service-${id}`} required value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
              <option value="">Choose…</option>
              {(services.data ?? [])
                .filter((s) => !s.retired_at)
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.id}
                  </option>
                ))}
            </Select>
          </Field>
          <Field label="Action" htmlFor={`kind-${id}`}>
            <Select id={`kind-${id}`} value={kind} onChange={(e) => setKind(e.target.value as ServiceAction["kind"])}>
              <option value="rollback">Roll back to an earlier version</option>
              <option value="restart">Restart</option>
            </Select>
          </Field>
        </div>
      )}
      <Field label="Send it as" htmlFor={`channel-${id}`}>
        <Select
          id={`channel-${id}`}
          value={draft.channel}
          onChange={(e) => set({ channel: e.target.value as ActionSettings["channel"] })}
        >
          <option value="webhook">A signed web request to your own tool</option>
          <option value="github">A GitHub Actions workflow</option>
        </Select>
      </Field>
      {draft.channel === "webhook" ? (
        <Field label="Address" htmlFor={`url-${id}`} hint="https://, or http:// inside your own network. No passwords in it.">
          <Input
            id={`url-${id}`}
            required
            value={draft.url}
            maxLength={500}
            placeholder="http://127.0.0.1:9101/actions"
            onChange={(e) => set({ url: e.target.value })}
          />
        </Field>
      ) : (
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Repository" htmlFor={`repo-${id}`}>
            <Input id={`repo-${id}`} required value={draft.repo} placeholder="owner/name" onChange={(e) => set({ repo: e.target.value })} />
          </Field>
          <Field label="Workflow file" htmlFor={`workflow-${id}`}>
            <Input
              id={`workflow-${id}`}
              required
              value={draft.workflow}
              placeholder="aegisflow.yml"
              onChange={(e) => set({ workflow: e.target.value })}
            />
          </Field>
          <Field label="Branch" htmlFor={`ref-${id}`}>
            <Input id={`ref-${id}`} required value={draft.ref} onChange={(e) => set({ ref: e.target.value })} />
          </Field>
        </div>
      )}
      <Field label="Who approves" htmlFor={`approval-${id}`}>
        <Select
          id={`approval-${id}`}
          value={draft.approval}
          onChange={(e) => set({ approval: e.target.value as ActionSettings["approval"] })}
        >
          <option value="second">A second responder approves it</option>
          <option value="confirm">The responder on the incident confirms it</option>
        </Select>
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={draft.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
        Responders can ask for it
      </label>
      {error ? <Alert tone="danger" title="Couldn't save it">{error}</Alert> : null}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={saving}>
          {saving ? "Saving…" : action ? "Save changes" : "Allow it"}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => onDone(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
