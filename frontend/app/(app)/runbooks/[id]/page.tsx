"use client";

// One runbook. Everyone reads it; responders and administrators change it,
// and administrators archive it.

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useState } from "react";

import { RunbookSections, runbookScope, runbookTested } from "@/components/knowledge";
import { EarlierVersions, WhatTheAiSees } from "@/components/runbook-more";
import { personName } from "@/components/oncall";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardBody } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe, writesRunbooks } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import { useQuery } from "@/lib/use-query";

export default function RunbookPage() {
  const { id } = useParams<{ id: string }>();
  const { api } = useAuth();
  const me = useMe();
  const query = useQuery(`runbook:${id}`, () => api.getRunbook(id));
  const people = useQuery("people", () => api.listPeople());
  const [asking, setAsking] = useState(false);
  const cancel = useCallback(() => setAsking(false), []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const runbook = query.data;

  const tested = runbook ? runbookTested(runbook) : null;
  const nameOf = (email: string) => people.data?.find((p) => p.email === email)?.display_name || email;

  async function change(call: () => Promise<unknown>) {
    setAsking(false);
    setSaving(true);
    setError(null);
    try {
      await call();
      await query.refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't change the runbook.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <Link
        href="/runbooks"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden />
        Back to Runbooks
      </Link>
      {query.error ? (
        <Alert tone="danger" title="Couldn't load this runbook">
          {query.error}
        </Alert>
      ) : !runbook ? (
        <p className="text-sm text-muted-foreground" role="status">
          Loading…
        </p>
      ) : (
        <>
          <header className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
            <div className="min-w-0">
              <p className="font-mono text-sm break-words text-muted-foreground">
                {runbook.ref} · {runbookScope(runbook)}
              </p>
              <h1 className="mt-1 text-3xl font-bold tracking-tight text-balance">{runbook.title}</h1>
              <p className="mt-1 text-sm break-words text-muted-foreground">
                Owner: {nameOf(runbook.created_by)} · Last changed by {nameOf(runbook.updated_by)} on{" "}
                {formatDateTime(runbook.updated_at)}
              </p>
              <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                <Badge tone={tested!.tone}>{tested!.text}</Badge>
                {runbook.last_tested_at ? (
                  <span>
                    Last tested by {nameOf(runbook.last_tested_by ?? "someone")} on {formatDateTime(runbook.last_tested_at)}
                  </span>
                ) : null}
              </p>
            </div>
            {writesRunbooks(me) ? (
              <div className="flex shrink-0 flex-wrap gap-2">
                <Button variant="outline" disabled={saving} onClick={() => setAsking(true)}>
                  Mark as tested
                </Button>
                <Link href={`/runbooks/${runbook.id}/edit`} className={buttonVariants({ variant: "outline" })}>
                  Edit
                </Link>
                {hasRole(me, "admin") ? (
                  <Button variant="outline" disabled={saving} onClick={() => void change(() => api.archiveRunbook(id, !runbook.archived_at))}>
                    {runbook.archived_at ? "Restore" : "Archive"}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </header>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          {runbook.archived_at ? (
            <Alert tone="warning" title="Archived">
              It isn&apos;t suggested on incidents any more. Earlier AI analyses may still cite it.
            </Alert>
          ) : null}
          <Card>
            <CardBody>
              <RunbookSections runbook={runbook} escalation={<OnCallNow />} />
            </CardBody>
          </Card>
          <WhatTheAiSees runbook={runbook} />
          <EarlierVersions runbook={runbook} nameOf={nameOf} />
          <ConfirmDialog
            open={asking}
            title={`Mark ${runbook.ref} as tested?`}
            confirmLabel="Yes, it works"
            onConfirm={() => void change(() => api.markRunbookTested(id))}
            onCancel={cancel}
          >
            Only if you followed its steps and they worked. It shows today&apos;s date and your name.
          </ConfirmDialog>
        </>
      )}
    </div>
  );
}

/** Who to call first: whoever the schedule says is on call at this moment. */
function OnCallNow() {
  const { api } = useAuth();
  const schedules = useQuery("schedules:1", () => api.schedules(1));
  if (schedules.error)
    return <p className="text-sm text-muted-foreground">Couldn&apos;t load who is on call: {schedules.error}</p>;
  if (!schedules.data) return <p className="text-sm text-muted-foreground">Checking who is on call…</p>;
  const onCall = schedules.data.filter((s) => s.on_call_now.person);
  return (
    <p className="text-sm">
      {onCall.length ? (
        <>
          On call now:{" "}
          {onCall.map((s, i) => (
            <span key={s.id}>
              {i ? ", " : ""}
              <span className="font-semibold">{personName(s.on_call_now.person)}</span> ({s.name})
            </span>
          ))}
          .{" "}
        </>
      ) : (
        "Nobody is on call right now. "
      )}
      <Link href="/oncall" className="underline underline-offset-4">
        See the schedule
      </Link>
    </p>
  );
}
