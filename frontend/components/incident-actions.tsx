"use client";

// Rolling back or restarting a service from an incident, with approval
// (FR-19, FR-24): test run, then ask, then another responder approves. The
// backend enforces every rule again. docs/actions.md

import { ExternalLink } from "lucide-react";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Input, Select } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth, useMe, worksIncidents } from "@/lib/auth";
import { formatDateTime, formatTimeShort, type Tone } from "@/lib/format";
import type { ActionRequest, ActionTestRun, Incident, IncidentActions, OfferedAction, Person } from "@/lib/types";

export const ACTION_STATUS: Record<ActionRequest["status"], { text: string; tone: Tone }> = {
  pending: { text: "Waiting for approval", tone: "warning" },
  running: { text: "Running", tone: "info" },
  succeeded: { text: "Done", tone: "success" },
  failed: { text: "Failed", tone: "danger" },
  unknown: { text: "Check the service", tone: "danger" },
  rejected: { text: "Rejected", tone: "neutral" },
  cancelled: { text: "Cancelled", tone: "neutral" },
  expired: { text: "Ran out of time", tone: "neutral" },
};

/** "Roll back payment-service from v2.5.0 to v2.4.1" */
export function actionHeadline(r: Pick<ActionRequest, "kind" | "service_id" | "from_version" | "to_version">): string {
  if (r.kind === "restart") return `Restart ${r.service_id}`;
  return `Roll back ${r.service_id}${r.from_version ? ` from ${r.from_version}` : ""} to ${r.to_version ?? "the version before"}`;
}

/** "payment-service will go back from v2.5.0, which is running now, to v2.4.1" */
function whatHappens(r: Pick<ActionRequest, "kind" | "service_id" | "from_version" | "to_version">): string {
  if (r.kind === "restart") return `${r.service_id} will restart${r.from_version ? ` and stay on ${r.from_version}` : ""}`;
  return `${r.service_id} will go back${r.from_version ? ` from ${r.from_version}, which is running now,` : ""} to ${r.to_version ?? "the version before"}`;
}

const said = (e: unknown, otherwise: string) => (e instanceof ApiError ? e.detail : otherwise);

/** What the card shows: anything waiting or running, or else how the latest one
 * went. Earlier ones, and those that ran out of time, are on the timeline.
 * `testing`: another action is being tried, so the last result makes way,
 * unless someone still has to check the service. */
export function shownRequests(requests: ActionRequest[], testing?: OfferedAction): ActionRequest[] {
  const active = requests.filter((r) => r.status === "pending" || r.status === "running");
  const latest = requests[0];
  if (active.length || !latest) return active;
  if (latest.status === "expired") return [];
  const other = testing && (testing.kind !== latest.kind || testing.service_id !== latest.service_id);
  return other && latest.status !== "unknown" ? [] : [latest];
}

export function ActionsCard({
  incident,
  data,
  error,
  people,
  onChanged,
}: {
  incident: Incident;
  data: IncidentActions | undefined;
  error: string | null;
  people?: Person[];
  onChanged: () => void;
}) {
  const me = useMe();
  /** The action tested last: only its result is shown. */
  const [testedId, setTestedId] = useState<string | null>(null);
  if (!data && !error) return null;
  const requests = shownRequests(data?.requests ?? [], data?.actions.find((a) => a.id === testedId));
  if (data && !data.actions.length && !requests.length) return null;
  const active = data?.requests.filter((r) => r.status === "pending" || r.status === "running") ?? [];
  const mine = worksIncidents(me) && incident.assigned_to === me.user_id;
  const canAsk = mine && incident.status === "mitigating";
  const why = !worksIncidents(me) || incident.status === "closed" || incident.status === "resolved"
    ? null
    : incident.status !== "mitigating"
      ? "Pick the incident up first: actions can only be used while it's Mitigating."
      : mine
        ? null
        : "Only the responder working on the incident can ask for one.";
  const nameOf = (email: string | null) => people?.find((p) => p.email === email)?.display_name || email || "someone";
  return (
    <Card aria-label="Actions">
      <CardHeader
        title="Actions"
        description="Try it first: a test run says what would happen and changes nothing. The AI can suggest these, never start them."
      />
      <CardBody className="space-y-4">
        {error ? <Alert tone="danger" title="Couldn't load the actions">{error}</Alert> : null}
        {requests.length ? (
          <ul className="space-y-3" aria-label="Requests">
            {requests.map((r) => (
              <RequestItem key={r.id} request={r} nameOf={nameOf} onChanged={onChanged} />
            ))}
          </ul>
        ) : null}
        {data?.actions.length && incident.status !== "closed" ? (
          <ul className="divide-y rounded-lg border" aria-label="Available actions">
            {data.actions.map((a) => (
              <ActionItem
                key={a.id}
                action={a}
                incidentId={incident.id}
                canAsk={canAsk && !active.some((r) => r.service_id === a.service_id)}
                current={testedId === a.id}
                onTest={() => setTestedId(a.id)}
                onChanged={onChanged}
              />
            ))}
          </ul>
        ) : null}
        {why && data?.actions.length ? <p className="text-xs text-muted-foreground">{why}</p> : null}
      </CardBody>
    </Card>
  );
}

function ActionItem({
  action,
  incidentId,
  canAsk,
  current,
  onTest,
  onChanged,
}: {
  action: OfferedAction;
  incidentId: string;
  canAsk: boolean;
  /** Tested last, so its result is the one to show. */
  current: boolean;
  onTest: () => void;
  onChanged: () => void;
}) {
  const { api } = useAuth();
  const [version, setVersion] = useState("");
  const [result, setTest] = useState<ActionTestRun | null>(null);
  const test = current ? result : null;
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState<"test" | "ask" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const second = action.approval === "second";
  const name = `${action.kind === "rollback" ? "Roll back" : "Restart"} ${action.service_id}`;
  const headline = test ? actionHeadline({ ...action, ...test }) : name;
  const reasonId = `action-reason-${action.id}`;

  async function runTest() {
    onTest();
    setBusy("test");
    setError(null);
    setTest(null);
    try {
      setTest(await api.testAction(incidentId, action.id, version || null));
      onChanged();
    } catch (e) {
      setError(said(e, "The test couldn't run."));
    } finally {
      setBusy(null);
    }
  }

  async function ask() {
    if (!test) return;
    setConfirming(false);
    setBusy("ask");
    setError(null);
    try {
      await api.requestAction(incidentId, {
        action_id: action.id,
        reason: reason.trim(),
        from_version: test.from_version,
        to_version: test.to_version,
      });
      setTest(null);
      setReason("");
      onChanged();
    } catch (e) {
      setError(said(e, "Couldn't ask for it."));
      setTest(null); // what it said may no longer be true
    } finally {
      setBusy(null);
    }
  }

  return (
    <li className="space-y-3 p-4" aria-label={name}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 font-medium">
            {name}
            {action.recommended_by.length ? (
              <Badge tone="info">Recommended by {action.recommended_by.map((r) => r.ref).join(", ")}</Badge>
            ) : null}
          </p>
          <p className="text-sm text-muted-foreground">
            {second ? "Another responder has to approve it." : "You confirm it yourself."}
          </p>
        </div>
        {canAsk ? (
          <div className="flex items-center gap-2">
            {action.kind === "rollback" && action.versions.length ? (
              <Select
                aria-label={`Version to roll back ${action.service_id} to`}
                className="w-auto"
                value={version}
                disabled={!!busy}
                onChange={(e) => {
                  setVersion(e.target.value);
                  setTest(null);
                }}
              >
                <option value="">The version before</option>
                {action.versions.map((v) => (
                  <option key={v.version} value={v.version}>
                    {v.version}, {formatDateTime(v.deployed_at)}
                    {v.rolled_back ? " (was rolled back)" : ""}
                  </option>
                ))}
              </Select>
            ) : null}
            <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void runTest()}>
              {busy === "test" ? "Testing…" : "Test run"}
            </Button>
          </div>
        ) : null}
      </div>
      {error && current ? <Alert tone="danger">{error}</Alert> : null}
      {canAsk && test ? (
        test.ok ? (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (second) void ask();
              else setConfirming(true);
            }}
          >
            <Alert tone="success" title="The test run passed. Nothing has changed yet.">
              <p>
                {second ? "If another responder approves it" : "If you go ahead"}, {whatHappens({ ...action, ...test })}.
              </p>
              <p className="mt-1 text-xs">The tool answered: {test.message}</p>
            </Alert>
            <Field label="Why" htmlFor={reasonId} hint="Goes on the timeline and to whoever approves it.">
              <Input
                id={reasonId}
                value={reason}
                maxLength={500}
                placeholder="e.g. Errors started right after the deploy"
                onChange={(e) => setReason(e.target.value)}
              />
            </Field>
            <Button type="submit" size="sm" disabled={!!busy || reason.trim().length < 3}>
              {busy === "ask" ? "Asking…" : second ? "Ask for approval" : `${name}…`}
            </Button>
          </form>
        ) : test.nothing_to_do ? (
          <Alert>{test.message}.</Alert>
        ) : (
          <Alert tone="warning" title="The test run didn't pass, so it can't be asked for">
            {test.message}
          </Alert>
        )
      ) : null}
      <ConfirmDialog
        open={confirming}
        title={`${headline}?`}
        confirmLabel={name}
        onCancel={() => setConfirming(false)}
        onConfirm={() => void ask()}
      >
        It starts straight away and can&apos;t be stopped from here.
      </ConfirmDialog>
    </li>
  );
}

function FollowUp({ request }: { request: ActionRequest }) {
  const found = request.follow_up;
  if (request.status !== "succeeded") return null;
  if (!found)
    return request.check_at ? (
      <p className="text-sm text-muted-foreground">
        The runbook&apos;s checks run again at {formatTimeShort(request.check_at)}, to see whether it worked.
      </p>
    ) : null;
  const again = request.check_at ? ` Checking once more at ${formatTimeShort(request.check_at)}.` : "";
  const title = !found.results.length
    ? "AegisFlow can't tell whether it worked"
    : { cleared: "The problem no longer shows", still_there: "The problem still shows", unknown: "Not clear yet whether it worked" }[
        found.outcome
      ];
  return (
    <Alert tone={found.outcome === "cleared" ? "success" : found.outcome === "still_there" ? "warning" : "info"} title={title}>
      {found.results.length ? (
        <ul>
          {found.results.map((r) => (
            <li key={r.label}>
              {r.label}: {r.answer === "unknown" ? "couldn't be checked" : r.answer}
              {r.detail ? ` (${r.detail})` : ""}
            </li>
          ))}
        </ul>
      ) : (
        "No runbook that fits has a check it can run again. Look at the service yourself."
      )}
      {again}
      {found.outcome === "cleared" ? " Move the incident to Review when you're satisfied." : ""}
    </Alert>
  );
}

function RequestItem({
  request: r,
  nameOf,
  onChanged,
}: {
  request: ActionRequest;
  nameOf: (email: string | null) => string;
  onChanged: () => void;
}) {
  const { api } = useAuth();
  const me = useMe();
  const [asking, setAsking] = useState<"approve" | "reject" | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = ACTION_STATUS[r.status];
  const headline = actionHeadline(r);
  const pending = r.status === "pending" && worksIncidents(me);
  const own = r.requested_by === me.user_id;

  async function decide(what: "approve" | "reject" | "cancel") {
    setAsking(null);
    setBusy(true);
    setError(null);
    try {
      await api.decideAction(r.id, what, what === "reject" ? note.trim() : undefined);
    } catch (e) {
      setError(said(e, "That didn't work."));
    } finally {
      setBusy(false);
      onChanged();
    }
  }

  const decided = r.status !== "cancelled" && r.decided_by_email
    ? ` · ${r.status === "rejected" ? "rejected" : r.approval === "second" ? "approved" : "confirmed"} by ${nameOf(r.decided_by_email)}`
    : "";
  return (
    <li className="space-y-2 rounded-lg border p-4" aria-label={headline}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 font-medium break-words">{headline}</p>
        <Badge tone={status.tone}>{status.text}</Badge>
      </div>
      <p className="text-xs text-muted-foreground">
        Asked by {nameOf(r.requested_by_email)} at {formatDateTime(r.requested_at)}
        {decided}
      </p>
      <p className="text-sm break-words">{r.reason}</p>
      {r.decision_note ? <p className="text-sm break-words text-muted-foreground">{r.decision_note}</p> : null}
      {r.result ? <p className="text-sm break-words text-muted-foreground">{r.result}</p> : null}
      {r.run_url ? (
        <a
          href={r.run_url}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className="inline-flex items-center gap-1 text-sm underline underline-offset-4"
        >
          Follow the run
          <ExternalLink className="size-3.5" aria-hidden />
        </a>
      ) : null}
      <FollowUp request={r} />
      {error ? <Alert tone="danger">{error}</Alert> : null}
      {r.status === "pending" ? (
        <div className="flex flex-wrap items-center gap-2">
          {pending && own ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide("cancel")}>
              Cancel request
            </Button>
          ) : null}
          {pending && !own ? (
            <>
              <Button size="sm" disabled={busy} onClick={() => setAsking("approve")}>
                Approve
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setAsking("reject")}>
                Reject
              </Button>
            </>
          ) : null}
          <span className="text-xs text-muted-foreground">
            {own ? "Another responder has to approve it" : "Waits for approval"} until {formatTimeShort(r.expires_at)}.
          </span>
        </div>
      ) : null}
      <ConfirmDialog
        open={asking === "approve"}
        title={`${headline}?`}
        confirmLabel="Approve and run"
        onCancel={() => setAsking(null)}
        onConfirm={() => void decide("approve")}
      >
        If you approve, {whatHappens(r)}. It is tested once more, then starts straight away and can&apos;t be stopped from here.
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === "reject"}
        title="Reject this request?"
        confirmLabel="Reject"
        onCancel={() => setAsking(null)}
        onConfirm={() => void decide("reject")}
      >
        <Field label="Why (optional)" htmlFor={`reject-${r.id}`}>
          <Input id={`reject-${r.id}`} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </ConfirmDialog>
    </li>
  );
}
