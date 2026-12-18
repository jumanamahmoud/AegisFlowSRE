"use client";

// Who is working on an incident (FR-16). Responders and admins can pick a
// person (or "Unassigned"); everyone else sees the name. Moving an incident
// to Mitigating assigns it to whoever did it automatically (backend).

import { UserRound } from "lucide-react";
import { useState } from "react";

import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import type { Incident, Person } from "@/lib/types";

/** "alice.smith@example.com" -> "alice.smith" (the full email is in the tooltip). */
export function shortName(email: string | null | undefined): string {
  if (!email) return "Unknown";
  return email.split("@")[0];
}

export function AssigneeControl({
  incident,
  people,
  onChanged,
  large = false,
}: {
  incident: Pick<Incident, "id" | "status" | "assigned_to" | "assigned_to_email">;
  people: Person[] | undefined;
  onChanged?: (updated: Incident) => void;
  /** The incident page's header size (h-9, normal text) instead of the compact one. */
  large?: boolean;
}) {
  const { api } = useAuth();
  const me = useMe();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const label = incident.assigned_to ? shortName(incident.assigned_to_email) : "Unassigned";
  if (!hasRole(me, "responder") || incident.status === "closed" || !people) {
    return (
      <span
        className={incident.assigned_to ? "inline-flex items-center gap-1 text-sm" : "text-sm text-muted-foreground"}
        title={incident.assigned_to_email ?? undefined}
      >
        {incident.assigned_to ? <UserRound className="size-3.5 text-muted-foreground" aria-hidden /> : null}
        {label}
      </span>
    );
  }

  async function assign(userId: string | null) {
    setSaving(true);
    setError(null);
    try {
      onChanged?.(await api.assign(incident.id, userId));
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't change who is assigned.");
    } finally {
      setSaving(false);
    }
  }

  // Someone assigned who no longer has a responder role still shows.
  const listed = people.some((p) => p.user_id === incident.assigned_to);

  return (
    <span className="inline-flex flex-col gap-1" onClick={(e) => e.stopPropagation()}>
      <select
        aria-label="Assigned to"
        value={incident.assigned_to ?? ""}
        disabled={saving}
        title={incident.assigned_to_email ?? "Nobody is working on this yet"}
        onChange={(e) => void assign(e.target.value || null)}
        className={
          large
            ? "h-9 max-w-56 cursor-pointer rounded-lg border border-input bg-card px-3 pr-8 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-wait disabled:opacity-60"
            : "h-7 max-w-40 cursor-pointer rounded-md border border-input bg-background px-2 pr-7 text-xs outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-wait disabled:opacity-60"
        }
      >
        <option value="">Unassigned</option>
        {incident.assigned_to && !listed ? (
          <option value={incident.assigned_to}>{shortName(incident.assigned_to_email)}</option>
        ) : null}
        {people.map((p) => (
          <option key={p.user_id} value={p.user_id}>
            {p.user_id === me.user_id
              ? `${p.display_name || shortName(p.email)} (me)`
              : p.display_name || shortName(p.email)}
          </option>
        ))}
      </select>
      {error ? (
        <span role="alert" className="max-w-56 text-xs text-destructive">
          {error}
        </span>
      ) : null}
    </span>
  );
}
