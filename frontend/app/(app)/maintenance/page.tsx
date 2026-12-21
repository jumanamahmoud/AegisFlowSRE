"use client";

// Planned maintenance (FR-4, FR-46). While a window is active, alerts for that
// service are recorded but open no incident and disturb nobody. Everyone can
// see the windows; administrators plan them and end them early.

import { cn } from "cn";
import { useCallback, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Input, Select } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import {
  type Tone,
  clockText,
  dateToLocalInput,
  formatDateTime,
  localInputToIso,
  windowState,
  zoneAbbreviation,
  zonedParts,
} from "@/lib/format";
import { getPreferences } from "@/lib/preferences";
import type { MaintenanceWindow } from "@/lib/types";
import { useQuery } from "@/lib/use-query";
import { validateWindow, type WindowErrors } from "@/lib/validation";

/** Ended or cancelled windows stay listed for this long. */
const PAST_DAYS = 7;

type WindowLook = { text: string; tone: Tone; past: boolean };

function windowLook(w: MaintenanceWindow, now: Date = new Date()): WindowLook {
  if (w.cancelled_at) {
    return new Date(w.cancelled_at) > new Date(w.starts_at)
      ? { text: "Ended early", tone: "success", past: true }
      : { text: "Cancelled", tone: "neutral", past: true };
  }
  const state = windowState(w, now);
  if (state === "active") return { text: "Active now", tone: "info", past: false };
  if (state === "upcoming") return { text: "Scheduled", tone: "neutral", past: false };
  return { text: "Ended", tone: "success", past: true };
}

const time = (d: Date) => {
  const p = zonedParts(d);
  return clockText(p.hour, p.minute);
};

function sameDay(a: Date, b: Date) {
  const x = zonedParts(a);
  const y = zonedParts(b);
  return x.year === y.year && x.month === y.month && x.day === y.day;
}

/** "" today, "Sun" within a week either way, else "17 Dec". */
function dayLabel(d: Date, now: Date) {
  if (sameDay(d, now)) return "";
  const days = Math.abs(d.getTime() - now.getTime()) / 86_400_000;
  const zone = getPreferences().timeZone ?? undefined;
  if (days < 6) return d.toLocaleDateString("en-GB", { weekday: "short", timeZone: zone });
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: zone });
}

/** "14:00 – 16:00", "Sun 02:00 – 03:30" or "17 Dec 04:00 – 18 Dec 01:00", in the viewer's time zone. */
function windowText(w: { starts_at: string; ends_at: string }, now: Date = new Date()): string {
  const s = new Date(w.starts_at);
  const e = new Date(w.ends_at);
  const from = `${dayLabel(s, now)} ${time(s)}`.trim();
  const to = sameDay(s, e) ? time(e) : `${dayLabel(e, now)} ${time(e)}`.trim();
  return `${from} – ${to}`;
}

export default function MaintenancePage() {
  const { api } = useAuth();
  const me = useMe();
  const windows = useQuery("maintenance-windows", () => api.listMaintenanceWindows(PAST_DAYS), {
    intervalMs: () => 30_000,
  });
  const canEdit = hasRole(me, "admin"); // planning maintenance is an administrator's job
  const zone = zoneAbbreviation();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Maintenance windows</h1>
        <p className="mt-1 text-sm text-pretty text-muted-foreground">
          Alerts arriving for a service during a planned window are recorded as suppressed, without opening an
          incident or paging anyone.
        </p>
      </div>

      <div className="grid items-start gap-6 lg:grid-cols-12">
        {canEdit ? (
          <div className="lg:col-span-4">
            <PlanWindow zone={zone} onCreated={() => void windows.refresh()} />
          </div>
        ) : null}

        <div className={canEdit ? "lg:col-span-8" : "lg:col-span-12"}>
          {windows.error ? (
            <Alert tone="danger" title="Couldn't load the maintenance windows">
              {windows.error}
            </Alert>
          ) : !windows.data ? (
            <p className="text-sm text-muted-foreground" role="status">
              Loading…
            </p>
          ) : (
            <div className="overflow-x-auto rounded-xl border bg-card shadow-xs">
              <table className="w-full text-left text-sm" aria-label="Maintenance windows">
                <thead className="border-b bg-muted/60 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  <tr>
                    <th scope="col" className="px-4 py-2.5">
                      Service &amp; reason
                    </th>
                    <th scope="col" className="px-4 py-2.5">
                      Window ({zone})
                    </th>
                    <th scope="col" className="px-4 py-2.5">
                      State
                    </th>
                    <th scope="col" className="px-4 py-2.5">
                      Suppressed
                    </th>
                    <th scope="col" className="px-4 py-2.5 text-right">
                      Action
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {windows.data.map((w) => (
                    <WindowRow key={w.id} window={w} canEdit={canEdit} onChanged={() => void windows.refresh()} />
                  ))}
                  {!windows.data.length ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">
                        No maintenance is planned.
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          )}
          <p className="mt-2 text-xs text-muted-foreground">
            Windows that ended or were cancelled stay listed for {PAST_DAYS} days.
          </p>
        </div>
      </div>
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
  const look = windowLook(w);
  const active = look.text === "Active now";
  const suppressed = w.suppressed ?? 0;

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
    <tr className={look.past ? "text-muted-foreground" : undefined}>
      <td className="px-4 py-3.5">
        <span className={cn("block font-mono text-[13px]", !look.past && "text-foreground")}>{w.service_id}</span>
        <span className="block text-sm break-words text-muted-foreground">
          {w.reason ? `${w.reason} · ` : ""}
          {w.created_by}
        </span>
        {w.cancelled_by ? (
          <span className="block text-xs text-muted-foreground">
            {look.text} by {w.cancelled_by}
          </span>
        ) : null}
        {error ? (
          <span role="alert" className="block text-xs text-destructive">
            {error}
          </span>
        ) : null}
      </td>
      <td
        className="px-4 py-3.5 font-mono text-xs whitespace-nowrap tabular-nums"
        title={`${formatDateTime(w.starts_at)} to ${formatDateTime(w.ends_at)}`}
      >
        {windowText(w)}
      </td>
      <td className="px-4 py-3.5">
        <Badge tone={look.tone}>{look.text}</Badge>
      </td>
      <td className="px-4 py-3.5 font-mono text-[13px] whitespace-nowrap tabular-nums">
        {suppressed} {suppressed === 1 ? "alert" : "alerts"}
      </td>
      <td className="px-4 py-3.5 text-right">
        {look.past ? (
          <span className="text-xs font-semibold">Archived</span>
        ) : canEdit ? (
          <Button
            variant={active ? "outline" : "ghost"}
            size="sm"
            disabled={saving}
            onClick={() => setConfirming(true)}
          >
            {saving ? "Saving…" : active ? "End early" : "Cancel"}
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
      </td>
    </tr>
  );
}

function PlanWindow({ zone, onCreated }: { zone: string; onCreated: () => void }) {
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
    <form
      className="flex flex-col gap-4 rounded-xl border bg-card p-6 shadow-xs"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label="Plan a window"
    >
      <h2 className="text-lg font-semibold tracking-tight">Plan a window</h2>
      <Field label="Service" htmlFor="mw-service" error={errors.service_id}>
        {typeService ? (
          <Input
            id="mw-service"
            value={service}
            onChange={(e) => setService(e.target.value)}
            placeholder="e.g. payment-service"
            className="font-mono"
            aria-invalid={!!errors.service_id}
          />
        ) : (
          <Select
            id="mw-service"
            value={service}
            onChange={(e) => setService(e.target.value)}
            className="font-mono"
            aria-invalid={!!errors.service_id}
          >
            <option value="">{services.data ? "Choose a service" : "Loading services…"}</option>
            {active.map((s) => (
              <option key={s.id} value={s.id}>
                {s.id}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
        <Field label={`Start (${zone})`} htmlFor="mw-start" hint="Empty: starts now" error={errors.starts_at}>
          <Input
            id="mw-start"
            type="datetime-local"
            value={startsAt}
            onChange={(e) => setStartsAt(e.target.value)}
            className="px-2 font-mono text-xs"
            aria-invalid={!!errors.starts_at}
          />
        </Field>
        <Field label={`End (${zone})`} htmlFor="mw-end" hint="At most 14 days" error={errors.ends_at}>
          <Input
            id="mw-end"
            type="datetime-local"
            value={endsAt}
            onChange={(e) => setEndsAt(e.target.value)}
            className="px-2 font-mono text-xs"
            aria-invalid={!!errors.ends_at}
          />
        </Field>
      </div>
      <Field label="Reason" htmlFor="mw-reason" hint="Optional" error={errors.reason}>
        <Input
          id="mw-reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="e.g. Postgres minor version upgrade"
          aria-invalid={!!errors.reason}
        />
      </Field>
      {error ? (
        <Alert tone="danger" title="Couldn't plan the window">
          {error}
        </Alert>
      ) : null}
      <Button type="submit" size="lg" className="w-full" disabled={saving}>
        {saving ? "Saving…" : "Schedule window"}
      </Button>
      {done ? (
        <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
          Window scheduled and recorded on the audit log: alerts for{" "}
          <span className="font-mono">{done.service_id}</span> are held {windowText(done)}.
        </p>
      ) : null}
    </form>
  );
}
