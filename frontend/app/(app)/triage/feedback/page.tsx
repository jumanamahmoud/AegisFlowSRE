"use client";

// How often the AI's cause was right, and triage limits that people's
// corrections suggest changing (FR-28). Suggestions only: an administrator
// makes the change in backend/.env.

import Link from "next/link";
import { useState } from "react";

import { AdminOnly } from "@/components/admin-only";
import { Badge } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert, Select } from "@/components/ui/field";
import { useAuth } from "@/lib/auth";
import { formatDateTime, VERDICT_LABELS, VERDICT_TONES } from "@/lib/format";
import type { FeedbackSummary, Verdict } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

const VERDICTS: Verdict[] = ["right", "partly", "wrong"];

export default function FeedbackPage() {
  return (
    <AdminOnly>
      <Feedback />
    </AdminOnly>
  );
}

function Feedback() {
  const { api } = useAuth();
  const [days, setDays] = useState(90);
  const summary = useQuery(`ai-feedback:${days}`, () => api.feedbackSummary(days));
  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">AI feedback</h1>
          <p className="mt-1 text-sm text-pretty text-muted-foreground">
            What responders said about the AI&apos;s causes, and where they corrected the triage.
          </p>
        </div>
        <Select aria-label="Period" className="w-auto" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={30}>Last 30 days</option>
          <option value={90}>Last 90 days</option>
          <option value={365}>Last year</option>
        </Select>
      </div>
      {summary.error ? (
        <Alert tone="danger" title="Couldn't load the feedback">
          {summary.error}
        </Alert>
      ) : !summary.data ? (
        <p className="text-sm text-muted-foreground" role="status">
          Loading…
        </p>
      ) : (
        <Summary data={summary.data} />
      )}
    </div>
  );
}

function Summary({ data }: { data: FeedbackSummary }) {
  const { triage } = data;
  return (
    <>
      <Card>
        <CardHeader
          title="Was the AI's cause right?"
          description={`${data.rated} of ${data.ai_analyses} AI ${data.ai_analyses === 1 ? "analysis" : "analyses"} rated`}
        />
        <CardBody className="space-y-5">
          <dl className="grid gap-3 sm:grid-cols-3">
            {VERDICTS.map((v) => (
              <div key={v} className="rounded-lg bg-muted/60 p-4">
                <dt className="text-sm text-muted-foreground">{VERDICT_LABELS[v]}</dt>
                <dd className="text-2xl font-bold tabular-nums">{data.verdicts[v]}</dd>
              </div>
            ))}
          </dl>
          {data.by_service.length ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm" aria-label="By service">
                <thead className="border-b text-xs font-semibold text-muted-foreground">
                  <tr>
                    <th scope="col" className="py-2 pr-4">
                      Service
                    </th>
                    {VERDICTS.map((v) => (
                      <th key={v} scope="col" className="px-4 py-2 text-right">
                        {VERDICT_LABELS[v]}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {data.by_service.map((s) => (
                    <tr key={s.service_id}>
                      <td className="py-2 pr-4 font-mono text-[13px]">{s.service_id}</td>
                      {VERDICTS.map((v) => (
                        <td key={v} className="px-4 py-2 text-right tabular-nums">
                          {s[v]}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-2 text-xs text-muted-foreground">
                Often wrong on one service? A runbook or evidence queries for it give the AI more to go on.
              </p>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Nobody has rated an analysis in this period. Responders do it under the AI analysis on an incident.
            </p>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Triage limits"
          description="Suggested only when people clearly and repeatedly disagreed with the triage. Nothing changes by itself."
        />
        <CardBody className="space-y-4">
          {data.suggestions.length ? (
            <>
              <ul className="space-y-3" aria-label="Suggestions">
                {data.suggestions.map((s) => (
                  <li key={s.setting} className="rounded-lg border p-4 text-sm">
                    <p className="font-semibold">
                      {s.name}: {s.current} → {s.suggested}
                    </p>
                    <p className="mt-1 text-muted-foreground">{s.why}</p>
                    <p className="mt-2">
                      <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all">
                        {s.setting}={s.suggested}
                      </code>
                    </p>
                  </li>
                ))}
              </ul>
              <p className="text-sm text-muted-foreground">
                To use one, put its line in <code className="font-mono text-xs">backend/.env</code> and restart the
                backend. To measure its effect on the sample alerts first, run{" "}
                <code className="font-mono text-xs">python -m scripts.calibrate_triage</code> in the backend folder.
              </p>
            </>
          ) : (
            <p className="text-sm">No change suggested.</p>
          )}
          <p className="text-sm text-muted-foreground">
            Based on {triage.incidents} triaged {triage.incidents === 1 ? "incident" : "incidents"}: the category was
            corrected on {triage.category_changed} and the severity on {triage.severity_changed}. The AI was skipped on{" "}
            {triage.skipped}, and {triage.missed} of those turned out to need it.
          </p>
        </CardBody>
      </Card>

      {data.recent.length ? (
        <Card>
          <CardHeader title="Latest answers" />
          <CardBody>
            <ul className="divide-y text-sm" aria-label="Latest answers">
              {data.recent.map((r) => (
                <li key={`${r.incident_id}-${r.updated_at}`} className="space-y-1 py-2.5">
                  <p className="flex flex-wrap items-center gap-2">
                    <Badge tone={VERDICT_TONES[r.verdict]}>{VERDICT_LABELS[r.verdict]}</Badge>
                    <Link href={`/incidents/${r.incident_id}`} className="font-mono text-xs underline underline-offset-4">
                      {r.ref || "Incident"}
                    </Link>
                    <span className="text-xs text-muted-foreground">
                      {[r.service_id, r.user_email, formatDateTime(r.updated_at)].filter(Boolean).join(" · ")}
                    </span>
                  </p>
                  {r.comment ? <p className="break-words">{r.comment}</p> : null}
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      ) : null}
    </>
  );
}
