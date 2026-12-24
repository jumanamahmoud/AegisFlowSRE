// What an incident's record says once it is over: cause, fix, key times and the
// actions taken. Everything here was recorded while it was worked on.

import { ACTION_STATUS, actionHeadline } from "@/components/incident-actions";
import { KeyTile } from "@/components/key-tile";
import { ResolutionCard } from "@/components/resolution";
import { Badge } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert } from "@/components/ui/field";
import { durationText, formatDateTime } from "@/lib/format";
import type { AuditEvent, Incident, IncidentActions, Person } from "@/lib/types";

function after(from: string, to: string): string {
  const minutes = Math.floor((new Date(to).getTime() - new Date(from).getTime()) / 60_000);
  return minutes < 1 ? "Under 1 min" : durationText(minutes);
}

/** When it was first picked up: the stored time, else what the timeline says. */
export function pickedUpAt(incident: Incident, events: AuditEvent[] | undefined): string | null {
  if (incident.acknowledged_at) return incident.acknowledged_at;
  const times = (events ?? [])
    .filter((e) => e.event_type === "incident.status_changed" && ["mitigating", "acknowledged"].includes(String(e.payload.to)))
    .map((e) => e.occurred_at);
  return times.sort()[0] ?? null;
}

export function PostmortemPanel({
  incident,
  events,
  actions,
  actionsError,
  people,
  canEdit,
  onChanged,
}: {
  incident: Incident;
  /** The timeline. */
  events: AuditEvent[] | undefined;
  actions: IncidentActions | undefined;
  actionsError: string | null;
  people?: Person[];
  canEdit: boolean;
  onChanged: () => void;
}) {
  const over = incident.status === "resolved" || incident.status === "closed";
  const recorded = !!(incident.root_cause && incident.fix);
  // The times stay from the first time round when an incident is reopened.
  const picked = incident.status !== "open" ? pickedUpAt(incident, events) : null;
  const reviewed = over ? incident.resolved_at : null;
  const closed = incident.status === "closed" ? incident.closed_at : null;
  const taken = (actions?.requests ?? []).filter((r) => ["succeeded", "failed", "unknown"].includes(r.status)).reverse();
  const nameOf = (email: string | null) => people?.find((p) => p.email === email)?.display_name || email || "someone";
  const affected = [incident.service_id, ...incident.grouped_services.filter((s) => s !== incident.service_id)];

  return (
    <section aria-label="Postmortem" className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">Postmortem</h2>
        <p className="text-sm text-muted-foreground">What was recorded while the incident was worked on</p>
      </div>
      {over ? null : (
        <Alert title="This incident isn't over yet">The record fills in as the incident is worked on.</Alert>
      )}
      <div className="grid gap-4 md:grid-cols-3">
        <KeyTile
          label="Time to pick up"
          value={picked ? after(incident.created_at, picked) : "Not recorded"}
          long={!picked}
          note={picked ? `Picked up ${formatDateTime(picked)}` : `Opened ${formatDateTime(incident.created_at)}`}
        />
        <KeyTile
          label="Time to fix"
          value={reviewed ? after(incident.created_at, reviewed) : over ? "Not recorded" : "Not fixed yet"}
          long={!reviewed}
          note={reviewed ? `First moved to Review ${formatDateTime(reviewed)}` : null}
        />
        <KeyTile
          label="Time to close"
          value={closed ? after(incident.created_at, closed) : "Not closed yet"}
          long={!closed}
          note={closed ? `Closed ${formatDateTime(closed)}` : null}
        />
      </div>
      <div className="grid items-start gap-6 lg:grid-cols-12">
        <div className="space-y-6 lg:col-span-8">
          <ResolutionCard incident={incident} canEdit={canEdit} onChanged={onChanged} />
          {!over && !recorded ? (
            <Card aria-label="Cause and fix">
              <CardHeader title="Cause and fix" />
              <CardBody>
                <p className="text-sm text-muted-foreground">Written down once the incident moves to Review.</p>
              </CardBody>
            </Card>
          ) : null}
          <Card aria-label="Actions taken">
            <CardHeader title="Actions taken" description="Rollbacks and restarts run from AegisFlow" />
            <CardBody>
              {actionsError && !actions ? (
                <Alert tone="danger" title="Couldn't load the actions">
                  {actionsError}
                </Alert>
              ) : !actions ? (
                <p className="text-sm text-muted-foreground">Loading…</p>
              ) : taken.length ? (
                <ol className="space-y-4 text-sm">
                  {taken.map((r) => (
                    <li key={r.id}>
                      <p className="flex flex-wrap items-center gap-2 font-medium">
                        {actionHeadline(r)}
                        <Badge tone={ACTION_STATUS[r.status].tone}>{ACTION_STATUS[r.status].text}</Badge>
                      </p>
                      <p className="break-words text-muted-foreground">Why: {r.reason}</p>
                      <p className="text-xs text-muted-foreground">
                        {formatDateTime(r.finished_at ?? r.started_at ?? r.requested_at)} · asked by {nameOf(r.requested_by_email)}
                        {r.approval === "second" && r.decided_by_email ? `, approved by ${nameOf(r.decided_by_email)}` : ""}
                      </p>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="text-sm text-muted-foreground">None.</p>
              )}
            </CardBody>
          </Card>
        </div>
        <Card className="lg:col-span-4" aria-label="What it affected">
          <CardHeader title="What it affected" />
          <CardBody>
            <dl className="space-y-3 text-sm">
              <div>
                <dt className="text-xs font-semibold text-muted-foreground">Services that alerted</dt>
                <dd className="font-mono">{affected.join(", ")}</dd>
              </div>
              <div>
                <dt className="text-xs font-semibold text-muted-foreground">Severity</dt>
                <dd>{incident.severity ?? "Not rated"}</dd>
              </div>
              <div>
                <dt className="text-xs font-semibold text-muted-foreground">Type of problem</dt>
                <dd className="capitalize">{incident.incident_category ?? "Not known"}</dd>
              </div>
            </dl>
          </CardBody>
        </Card>
      </div>
    </section>
  );
}
