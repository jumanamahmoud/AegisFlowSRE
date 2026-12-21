"use client";

// Who is working on an incident (FR-16). The first responder to change its
// status picks it up; after that only they can change it, until they hand it
// over to another responder. Everyone sees the name; there is no picker.

import { Menu } from "@base-ui/react/menu";
import { cn } from "cn";
import { ChevronDown, UserRound } from "lucide-react";
import { useCallback, useState } from "react";

import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ApiError } from "@/lib/api";
import { incidentOwner, useAuth, useMe, worksIncidents } from "@/lib/auth";
import type { Incident, Person } from "@/lib/types";

/** "alice.smith@example.com" -> "alice.smith" (the full email is in the tooltip). */
export function shortName(email: string | null | undefined): string {
  if (!email) return "Unknown";
  return email.split("@")[0];
}

/** The name shown for whoever is working on an incident. */
export function ownerName(
  incident: Pick<Incident, "assigned_to" | "assigned_to_email">,
  people: Person[] | undefined,
): string | null {
  if (!incident.assigned_to) return null;
  const person = people?.find((p) => p.user_id === incident.assigned_to);
  return person?.display_name || shortName(incident.assigned_to_email ?? person?.email);
}

export function OwnerControl({
  incident,
  people,
  onChanged,
}: {
  incident: Pick<Incident, "id" | "status" | "assigned_to" | "assigned_to_email">;
  /** The active responders (GET /people). */
  people: Person[] | undefined;
  onChanged?: (updated: Incident) => void;
}) {
  const { api } = useAuth();
  const me = useMe();
  const [to, setTo] = useState<Person | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = useCallback(() => setTo(null), []);

  const name = ownerName(incident, people);
  const owner = incidentOwner(incident, people);
  const mine = !!owner && owner === me.user_id;
  const others = (people ?? []).filter((p) => p.user_id !== me.user_id);
  const canHandOver = mine && worksIncidents(me) && incident.status !== "closed" && others.length > 0;

  async function handOver(person: Person) {
    setTo(null);
    setSaving(true);
    setError(null);
    try {
      onChanged?.(await api.handOver(incident.id, person.user_id));
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't hand it over.");
    } finally {
      setSaving(false);
    }
  }

  const label = !name ? (
    <span className="text-muted-foreground">Not picked up yet</span>
  ) : (
    <>
      <span title={incident.assigned_to_email ?? undefined} className="font-medium">
        {name}
        {mine ? " (you)" : ""}
      </span>
      {!owner ? <span className="text-xs text-muted-foreground"> · no longer a responder</span> : null}
    </>
  );

  return (
    <span className="inline-flex flex-col items-start gap-1">
      <span className="inline-flex h-9 items-center gap-2 rounded-lg border bg-card px-3 text-sm" aria-label="Working on it">
        <UserRound className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span>{label}</span>
        {canHandOver ? (
          <Menu.Root>
            <Menu.Trigger
              disabled={saving}
              className={cn(
                "ml-1 inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-xs font-semibold text-primary hover:bg-muted",
                "disabled:opacity-50 data-[popup-open]:bg-muted",
              )}
            >
              {saving ? "Handing over…" : "Hand over"}
              <ChevronDown className="size-3" aria-hidden />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner sideOffset={4} align="end" className="z-50">
                <Menu.Popup className="min-w-48 rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md outline-none">
                  {others.map((p) => (
                    <Menu.Item
                      key={p.user_id}
                      onClick={() => setTo(p)}
                      className="block cursor-pointer rounded-md px-2.5 py-1.5 outline-none data-[highlighted]:bg-muted"
                    >
                      {p.display_name || shortName(p.email)}
                    </Menu.Item>
                  ))}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        ) : null}
      </span>
      {owner && !mine && worksIncidents(me) && incident.status !== "closed" ? (
        <span className="text-xs text-muted-foreground">Only {name} can change its status.</span>
      ) : null}
      {error ? (
        <span role="alert" className="max-w-64 text-xs text-destructive">
          {error}
        </span>
      ) : null}
      <ConfirmDialog
        open={!!to}
        title={`Hand this incident over to ${to ? to.display_name || shortName(to.email) : ""}?`}
        confirmLabel="Hand over"
        cancelLabel="Keep it"
        onCancel={cancel}
        onConfirm={() => to && void handOver(to)}
      >
        It becomes theirs: only they can change its status from now on. It&apos;s recorded on the timeline.
      </ConfirmDialog>
    </span>
  );
}
