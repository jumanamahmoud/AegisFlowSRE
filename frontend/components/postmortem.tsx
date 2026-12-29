"use client";

// The Postmortem tab: telling people while an incident is worked on (FR-25), and
// what is written down once it is over (FR-26). It can't be closed without it.

import { useState } from "react";

import { ACTION_STATUS, actionHeadline } from "@/components/incident-actions";
import { ActionItemsCard } from "@/components/action-items";
import { PostmortemText } from "@/components/postmortem-draft";
import { ResolutionCard } from "@/components/resolution";
import { StakeholderUpdateCard } from "@/components/stakeholder-update";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { durationText, formatDateTime, incidentRef } from "@/lib/format";
import type { AuditEvent, Communication, Incident, IncidentActions, Person } from "@/lib/types";

function after(from: string, to: string): string {
  const minutes = Math.floor((new Date(to).getTime() - new Date(from).getTime()) / 60_000);
  return minutes < 1 ? "Under 1 min" : durationText(minutes);
}

/** When it was first picked up, from the timeline as in the reports; the stored time can be a migration's. */
export function pickedUpAt(incident: Incident, events: AuditEvent[] | undefined): string | null {
  const times = (events ?? [])
    .filter((e) => e.event_type === "incident.status_changed" && ["mitigating", "acknowledged"].includes(String(e.payload.to)))
    .filter((e) => e.actor !== "system:migration")
    .map((e) => e.occurred_at);
  return times.sort()[0] ?? incident.acknowledged_at ?? null;
}

/** One figure about the incident, tinted, inside the postmortem card. */
function Tile({ label, value, note }: { label: string; value: string; note?: string | null }) {
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-1 rounded-lg bg-muted/60 p-4">
      <p className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{label}</p>
      <p className="font-heading text-xl font-bold tracking-tight">{value}</p>
      {note ? <p className="text-xs break-words text-muted-foreground">{note}</p> : null}
    </div>
  );
}

export function PostmortemPanel({
  incident,
  events,
  actions,
  actionsError,
  communication,
  communicationError,
  people,
  isResponder,
  canEdit,
  onChanged,
}: {
  incident: Incident;
  /** The timeline. */
  events: AuditEvent[] | undefined;
  actions: IncidentActions | undefined;
  actionsError: string | null;
  communication: Communication | undefined;
  communicationError: string | null;
  people?: Person[];
  /** Any responder: writes the draft and action items. */
  isResponder: boolean;
  /** The responder working on it (or any, if nobody is): publishes. */
  canEdit: boolean;
  onChanged: () => void;
}) {
  const { api } = useAuth();
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const over = incident.status === "resolved" || incident.status === "closed";
  // The times stay from the first time round when an incident is reopened.
  const picked = incident.status !== "open" ? pickedUpAt(incident, events) : null;
  const reviewed = over ? incident.resolved_at : null;
  const closed = incident.status === "closed" ? incident.closed_at : null;
  const taken = (actions?.requests ?? []).filter((r) => ["succeeded", "failed", "unknown"].includes(r.status)).reverse();
  const nameOf = (email: string | null) => people?.find((p) => p.email === email)?.display_name || email || "someone";
  const affected = [incident.service_id, ...incident.grouped_services.filter((s) => s !== incident.service_id)];
  const postmortem = communication?.postmortem ?? null;
  const published = postmortem?.status === "published";
  const ref = incidentRef(incident);

  async function publish() {
    setPublishing(true);
    setError(null);
    try {
      await api.publishPostmortem(incident.id, postmortem!.version);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't publish the postmortem.");
    } finally {
      setPublishing(false);
    }
  }

  return (
    <section aria-label="Postmortem" className="space-y-6">
      <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-end">
        <div className="min-w-0">
          <p className="font-mono text-xs text-muted-foreground">
            {ref}
            {closed ? ` · Closed ${formatDateTime(closed)} (${after(incident.created_at, closed)})` : over ? " · In Review" : " · Still being worked on"}
          </p>
          <h2 className="text-2xl font-bold tracking-tight">Postmortem &amp; status update</h2>
          <p className="text-sm text-pretty text-muted-foreground">
            The AI drafts both from what was recorded. Nothing is published until a responder approves it.
          </p>
        </div>
        {published ? (
          <Button size="lg" disabled className="shrink-0 self-start lg:self-auto">
            Postmortem published
          </Button>
        ) : over && canEdit && postmortem ? (
          <Button
            size="lg"
            className="shrink-0 self-start lg:self-auto"
            disabled={publishing || editing || postmortem.missing.length > 0}
            title={editing ? "Save your text first" : postmortem.missing.length ? `Still to write: ${postmortem.missing.join(", ")}` : undefined}
            onClick={() => setConfirm(true)}
          >
            {publishing ? "Publishing…" : "Approve & publish postmortem"}
          </Button>
        ) : null}
      </div>
      {error ? <Alert tone="danger">{error}</Alert> : null}
      {communicationError && !communication ? (
        <Alert tone="danger" title="Couldn't load the postmortem and updates">
          {communicationError}
        </Alert>
      ) : null}
      <div className="grid items-start gap-6 lg:grid-cols-12">
        <div className="min-w-0 space-y-6 lg:col-span-8">
          <Card aria-label="Postmortem draft">
            <CardHeader
              title={`${published ? "Postmortem" : "Postmortem draft"} · ${ref}`}
              description={
                published && postmortem.published_at
                  ? `Published by ${nameOf(postmortem.published_by)}, ${formatDateTime(postmortem.published_at)}`
                  : incident.status === "closed"
                    ? undefined
                    : "Needed before the incident can be closed"
              }
              action={
                published ? (
                  <Badge tone="success">Published</Badge>
                ) : postmortem ? (
                  <Badge tone="warning">Draft · Awaiting review</Badge>
                ) : null
              }
            />
            <CardBody className="space-y-5">
              <div className="grid gap-3 sm:grid-cols-3">
                <Tile
                  label="Time to pick up"
                  value={picked ? after(incident.created_at, picked) : "Not recorded"}
                  note={picked ? formatDateTime(picked) : null}
                />
                <Tile
                  label="Time to fix"
                  value={reviewed ? after(incident.created_at, reviewed) : over ? "Not recorded" : "Not fixed yet"}
                  note={reviewed ? `First moved to Review ${formatDateTime(reviewed)}` : null}
                />
                <Tile
                  label="Services affected"
                  value={`${affected.length} ${affected.length === 1 ? "service" : "services"}`}
                  note={affected.join(", ")}
                />
              </div>
              {!over ? (
                <Alert title="This incident isn't over yet">
                  The postmortem is written once it moves to Review. You can already tell people about it and add action items.
                </Alert>
              ) : communication ? (
                <PostmortemText
                  incident={incident}
                  postmortem={postmortem && { ...postmortem, updated_by: nameOf(postmortem.updated_by) }}
                  canWrite={isResponder}
                  canPublish={canEdit}
                  onEditing={setEditing}
                  onChanged={onChanged}
                />
              ) : communicationError ? null : (
                <p className="text-sm text-muted-foreground">Loading…</p>
              )}
            </CardBody>
          </Card>
          {/* Incidents closed before postmortems were needed. */}
          {incident.status === "closed" && communication && !postmortem ? (
            <ResolutionCard incident={incident} canEdit={canEdit} onChanged={onChanged} />
          ) : null}
          {communication ? (
            <ActionItemsCard
              incidentId={incident.id}
              items={communication.items}
              suggestions={postmortem?.suggested_actions ?? []}
              people={people}
              canEdit={isResponder}
              onChanged={onChanged}
            />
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
        {communication ? (
          <aside className="lg:col-span-4">
            <StakeholderUpdateCard
              incident={incident}
              updates={communication.updates}
              services={communication.services}
              emailReaders={communication.email_readers}
              canPublish={canEdit}
              nameOf={nameOf}
              onChanged={onChanged}
            />
          </aside>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirm}
        title="Publish this postmortem?"
        confirmLabel="Publish it"
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false);
          void publish();
        }}
      >
        Its cause and fix are saved on the incident, for people who meet a similar one later. After this, only the responder
        working on the incident can correct it.
      </ConfirmDialog>
    </section>
  );
}
