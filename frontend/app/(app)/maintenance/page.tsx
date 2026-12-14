"use client";

// Planned maintenance (FR-4, FR-46). While a window is active, alerts for that
// service are recorded but open no incident and disturb nobody. Everyone can
// see the windows; responders and admins can plan one or end it early.

import { useCallback, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Input, Select, Textarea } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { dateToLocalInput, formatDateTime, localInputToIso, windowState } from "@/lib/format";
import type { MaintenanceWindow } from "@/lib/types";
import { useQuery } from "@/lib/use-query";
import { validateWindow, type WindowErrors } from "@/lib/validation";

export default function MaintenancePage() {
  const { api } = useAuth();
  const me = useMe();
  const windows = useQuery("maintenance-windows", () => api.listMaintenanceWindows(), { intervalMs: () => 30_000 });
  const canEdit = hasRole(me, "responder");

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Maintenance</h1>
        <p className="text-sm text-muted-foreground">
          During a maintenance window, alerts for that service are recorded but open no incident and notify
          nobody.
        </p>
      </div>

      {canEdit ? <PlanWindow onCreated={() => void windows.refresh()} /> : null}

      <Card>
        <CardHeader title="Current and upcoming windows" />
        <CardBody>
          {windows.error ? (
            <Alert tone="danger" title="Couldn't load the maintenance windows">
              {windows.error}
            </Alert>
          ) : !windows.data ? (
            <p className="text-sm text-muted-foreground" role="status">
              Loading…
            </p>
          ) : windows.data.length === 0 ? (
            <p className="text-sm text-muted-foreground">No maintenance is planned.</p>
          ) : (
            <ul className="divide-y">
              {windows.data.map((w) => (
                <WindowRow key={w.id} window={w} canEdit={canEdit} onChanged={() => void windows.refresh()} />
              ))}
            </ul>
          )}
        </CardBody>
      </Card>
    </div>
  );
}

function WindowRow({
  window: w,
  canEdit,
  onChanged,
}: {
  window: MaintenanceWindow;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const { api } = useAuth();
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = useCallback(() => setConfirming(false), []);
  const state = windowState(w);
  const active = state === "active";

  async function end() {
    setConfirming(false);
    setSaving(true);
    setError(null);
    try {
      await api.cancelMaintenanceWindow(w.id);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't change the window.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3 text-sm">
      <div className="min-w-0 space-y-0.5">
        <p>
          <span className="font-mono font-medium">{w.service_id}</span>{" "}
          <span
            className={
              active
                ? "ml-1 rounded-md bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-950 dark:text-amber-200"
                : "ml-1 rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground"
            }
          >
            {active ? "Active now" : "Upcoming"}
          </span>
        </p>
        <p className="text-muted-foreground">
          {active ? `Until ${formatDateTime(w.ends_at)}` : `${formatDateTime(w.starts_at)} to ${formatDateTime(w.ends_at)}`}
        </p>
        {w.reason ? <p className="break-words">{w.reason}</p> : null}
        <p className="text-xs text-muted-foreground">Planned by {w.created_by}</p>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      {canEdit ? (
        <Button variant="outline" size="sm" disabled={saving} onClick={() => setConfirming(true)}>
          {saving ? "Saving…" : active ? "End now" : "Cancel"}
        </Button>
      ) : null}
      <ConfirmDialog
        open={confirming}
        title={active ? "End this maintenance window now?" : "Cancel this maintenance window?"}
        confirmLabel={active ? "Yes, end it" : "Yes, cancel it"}
        cancelLabel="Keep it"
        onCancel={cancel}
        onConfirm={() => void end()}
      >
        Alerts for <span className="font-mono">{w.service_id}</span> will open incidents and notify people again
        {active ? " straight away" : ""}.
      </ConfirmDialog>
    </li>
  );
}

function PlanWindow({ onCreated }: { onCreated: () => void }) {
  const { api } = useAuth();
  const services = useQuery("services", () => api.listServices());
  const [service, setService] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState(() => dateToLocalInput(new Date(Date.now() + 60 * 60 * 1000)));
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<WindowErrors>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<MaintenanceWindow | null>(null);

  const active = (services.data ?? []).filter((s) => !s.retired_at);
  // If the service map can't be read, let people type the service id instead.
  const typeService = !!services.error || (services.data !== undefined && active.length === 0);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const form = { service_id: service, starts_at: startsAt, ends_at: endsAt, reason };
    const found = validateWindow(form);
    setErrors(found);
    setDone(null);
    if (Object.keys(found).length) return;
    setSaving(true);
    setError(null);
    try {
      const created = await api.createMaintenanceWindow({
        service_id: service.trim(),
        starts_at: localInputToIso(startsAt),
        ends_at: localInputToIso(endsAt)!,
        reason,
      });
      setDone(created);
      setReason("");
      setStartsAt("");
      onCreated();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't plan the window.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader title="Plan maintenance" description="Times are in your time zone" />
      <CardBody>
        <form className="space-y-4" onSubmit={(e) => void submit(e)} noValidate>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Service" htmlFor="mw-service" error={errors.service_id}>
              {typeService ? (
                <Input
                  id="mw-service"
                  value={service}
                  onChange={(e) => setService(e.target.value)}
                  placeholder="e.g. payment-service"
                  aria-invalid={!!errors.service_id}
                />
              ) : (
                <Select
                  id="mw-service"
                  value={service}
                  onChange={(e) => setService(e.target.value)}
                  aria-invalid={!!errors.service_id}
                >
                  <option value="">{services.data ? "Choose a service" : "Loading services…"}</option>
                  {active.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name === s.id ? s.id : `${s.name} (${s.id})`}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Starts" htmlFor="mw-start" hint="Leave empty to start now" error={errors.starts_at}>
              <Input
                id="mw-start"
                type="datetime-local"
                value={startsAt}
                onChange={(e) => setStartsAt(e.target.value)}
                aria-invalid={!!errors.starts_at}
              />
            </Field>
            <Field label="Ends" htmlFor="mw-end" hint="At most 14 days" error={errors.ends_at}>
              <Input
                id="mw-end"
                type="datetime-local"
                value={endsAt}
                onChange={(e) => setEndsAt(e.target.value)}
                aria-invalid={!!errors.ends_at}
              />
            </Field>
          </div>
          <Field label="Reason (optional)" htmlFor="mw-reason" error={errors.reason}>
            <Textarea
              id="mw-reason"
              className="min-h-16"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Database upgrade"
              aria-invalid={!!errors.reason}
            />
          </Field>
          {error ? (
            <Alert tone="danger" title="Couldn't plan the window">
              {error}
            </Alert>
          ) : null}
          {done ? (
            <Alert tone="success" title="Maintenance planned">
              Alerts for <span className="font-mono">{done.service_id}</span> are held from{" "}
              {formatDateTime(done.starts_at)} to {formatDateTime(done.ends_at)}.
            </Alert>
          ) : null}
          <Button type="submit" disabled={saving}>
            {saving ? "Saving…" : "Plan maintenance"}
          </Button>
        </form>
      </CardBody>
    </Card>
  );
}
