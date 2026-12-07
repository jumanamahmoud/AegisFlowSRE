"use client";

// Change an incident's status (FR-15). Responders and admins get one
// dropdown listing every status (Open, Mitigating, Review, Closed). Only the
// next step is selectable, so the order open → mitigating → review → closed
// is kept (a reviewed incident can also go back to Open). Viewers, and closed
// incidents, just show the status.

import { cn } from "cn";
import { useCallback, useState } from "react";

import { StatusBadge } from "@/components/incident-badges";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { CURRENT_STATUSES, STATUS_LABELS, canMoveTo, statusTone } from "@/lib/format";
import type { Incident, IncidentStatus } from "@/lib/types";

const TONE_CLASSES = {
  neutral: "border-border bg-muted text-muted-foreground",
  info: "border-sky-200 bg-sky-50 text-sky-800 dark:border-sky-800 dark:bg-sky-950/60 dark:text-sky-200",
  success: "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-200",
  warning: "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200",
  danger: "border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950/60 dark:text-red-200",
};

export function StatusControl({
  incident,
  onChanged,
  className,
}: {
  incident: Pick<Incident, "id" | "status">;
  onChanged?: (updated: Incident) => void;
  className?: string;
}) {
  const { api } = useAuth();
  const me = useMe();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const cancelClose = useCallback(() => setConfirmClose(false), []);

  if (!hasRole(me, "responder") || incident.status === "closed") {
    return <StatusBadge status={incident.status} />;
  }

  async function change(target: IncidentStatus) {
    setSaving(true);
    setError(null);
    try {
      const updated = await api.changeStatus(incident.id, target);
      onChanged?.(updated);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't change the status.");
    } finally {
      setSaving(false);
    }
  }

  function choose(target: IncidentStatus) {
    if (target === incident.status) return;
    // Closing is final, so ask first.
    if (target === "closed") setConfirmClose(true);
    else void change(target);
  }

  // Legacy "acknowledged" incidents show their current status first.
  const options = CURRENT_STATUSES.includes(incident.status) ? CURRENT_STATUSES : [incident.status, ...CURRENT_STATUSES];

  return (
    <span className={cn("inline-flex flex-col gap-1", className)} onClick={(e) => e.stopPropagation()}>
      <select
        aria-label="Change status"
        value={incident.status}
        disabled={saving}
        onChange={(e) => choose(e.target.value as IncidentStatus)}
        className={cn(
          "h-7 cursor-pointer rounded-md border px-2 pr-7 text-xs font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-wait disabled:opacity-60",
          TONE_CLASSES[statusTone(incident.status)],
        )}
      >
        {options.map((s) => (
          <option key={s} value={s} disabled={s !== incident.status && !canMoveTo(incident.status, s)}>
            {saving && s === incident.status ? "Saving…" : STATUS_LABELS[s]}
          </option>
        ))}
      </select>
      {error ? (
        <span role="alert" className="max-w-56 text-xs text-destructive">
          {error}
        </span>
      ) : null}
      <ConfirmDialog
        open={confirmClose}
        title="Close this incident?"
        confirmLabel="Yes, close it"
        destructive
        onCancel={cancelClose}
        onConfirm={() => {
          setConfirmClose(false);
          void change("closed");
        }}
      >
        Closing marks the incident as completely finished. A closed incident can&apos;t be reopened.
      </ConfirmDialog>
    </span>
  );
}
