"use client";

import { ArrowLeft, Loader2 } from "lucide-react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { Suspense } from "react";

import { AnalysisBadge, ReviewBadge, SeverityBadge } from "@/components/incident-badges";
import { Markdown } from "@/components/markdown";
import { ServiceFactsCard } from "@/components/service-facts";
import { StatusControl } from "@/components/status-control";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert } from "@/components/ui/field";
import { AssigneeControl } from "@/components/assignee-control";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import {
  analysisInProgress,
  dispositionMessage,
  eventDetail,
  eventLabel,
  formatDateTime,
  humanize,
  incidentTitle,
  percent,
  reviewReasonLabel,
  timeAgo,
} from "@/lib/format";
import type { Analysis, AuditEvent, Disposition, Incident, Person } from "@/lib/types";
import { versionLabel } from "@/lib/questions";
import { useQuery } from "@/lib/use-query";

export default function IncidentPage() {
  return (
    <Suspense>
      <IncidentDetail />
    </Suspense>
  );
}

function IncidentDetail() {
  const { id } = useParams<{ id: string }>();
  const params = useSearchParams();
  const { api } = useAuth();
  const me = useMe();
  const people = useQuery("people", () => api.listPeople(), { enabled: hasRole(me, "responder") });

  // Poll quickly while the analysis runs so the result shows up by itself,
  // and slowly otherwise (live push updates come in Phase 6).
  const incidentQuery = useQuery(`incident:${id}`, () => api.getIncident(id), {
    intervalMs: (current) => (!current || analysisInProgress(current.analysis_status) ? 3_000 : 15_000),
  });
  const incident = incidentQuery.data;
  const busy = !incident || analysisInProgress(incident.analysis_status);
  // Re-read the analysis and timeline whenever the incident changes.
  const version = incident ? `${incident.analysis_status}:${incident.analysis_updated_at}:${incident.updated_at}` : "";
  const analyses = useQuery(`analyses:${id}:${version}`, () => api.getAnalyses(id), { enabled: !!incident });
  const timeline = useQuery(`timeline:${id}`, () => api.getTimeline(id), {
    enabled: !!incident,
    intervalMs: busy ? 3_000 : 15_000,
  });

  const serviceId = incident?.service_id ?? "";
  const service = useQuery(`service:${serviceId}`, () => api.getService(serviceId), { enabled: !!serviceId });

  const submitted = params.get("from") === "alert" ? (params.get("d") as Disposition | null) : null;

  if (incidentQuery.loading) {
    return <p className="py-10 text-center text-sm text-muted-foreground" role="status">Loading incident…</p>;
  }
  if (!incident) {
    return (
      <div className="space-y-4">
        <BackLink />
        <Alert tone="danger" title="Couldn't load this incident">
          {incidentQuery.error === "Incident not found" ? "There is no incident with this id." : incidentQuery.error}
        </Alert>
      </div>
    );
  }

  const latest = analyses.data?.[0];

  return (
    <div className="space-y-5">
      <BackLink />

      {submitted ? (
        <Alert tone="success" title="Alert received">
          {dispositionMessage(submitted, incident.service_id)}
        </Alert>
      ) : null}

      <div className="space-y-2">
        <div className="flex flex-wrap items-start gap-2">
          <StatusControl
            incident={incident}
            onChanged={() => {
              void incidentQuery.refresh();
              void timeline.refresh();
            }}
          />
          <SeverityBadge severity={incident.severity} />
          <AnalysisBadge status={incident.analysis_status} />
          {incident.needs_review ? <ReviewBadge /> : null}
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">{incidentTitle(incident)}</h1>
        <p className="text-sm text-muted-foreground">
          <span className="font-mono text-foreground">{incident.service_id}</span>
          {incident.source ? <> · from {humanize(incident.source)}</> : null}
          {" · opened "}
          <span title={timeAgo(incident.created_at)}>{formatDateTime(incident.created_at)}</span>
        </p>
        {incidentQuery.error ? (
          <p className="text-xs text-amber-700 dark:text-amber-300">Live refresh paused: {incidentQuery.error}</p>
        ) : null}
      </div>

      {incident.needs_review ? <ReviewNotice incident={incident} /> : null}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="space-y-5">
          <AnalysisCard incident={incident} analysis={latest} error={analyses.error} />
          <Card>
            <CardHeader title="Alert" description="What the monitoring tool or responder reported" />
            <CardBody>
              <pre className="font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">{incident.alert}</pre>
            </CardBody>
          </Card>
        </div>
        <div className="space-y-5">
          <OwnershipCard
            incident={incident}
            people={people.data}
            onChanged={() => {
              void incidentQuery.refresh();
              void timeline.refresh();
            }}
          />
          <FactsCard incident={incident} analysis={latest} />
          <ServiceFactsCard serviceId={incident.service_id} service={service.data} error={service.error} />
          <RelatedCard incident={incident} analysis={latest} />
          <TimelineCard events={timeline.data} error={timeline.error} />
        </div>
      </div>
    </div>
  );
}

function BackLink() {
  return (
    <Link href="/incidents" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft className="size-4" aria-hidden />
      All incidents
    </Link>
  );
}

function ReviewNotice({ incident }: { incident: Incident }) {
  return (
    <Alert tone="warning" title="This incident needs a person to check it">
      <p>The quick triage was not confident, so please check the category and severity.</p>
      {incident.review_reasons.length ? (
        <ul className="mt-1 list-disc pl-5">
          {incident.review_reasons.map((r) => (
            <li key={r}>{reviewReasonLabel(r)}</li>
          ))}
        </ul>
      ) : null}
    </Alert>
  );
}

function AnalysisCard({
  incident,
  analysis,
  error,
}: {
  incident: Incident;
  analysis: Analysis | undefined;
  error: string | null;
}) {
  let body: React.ReactNode;
  if (analysisInProgress(incident.analysis_status)) {
    body = (
      <div className="flex items-center gap-3 py-4 text-sm text-muted-foreground" role="status">
        <Loader2 className="size-5 animate-spin" aria-hidden />
        <div>
          <p className="font-medium text-foreground">
            {incident.analysis_status === "queued" ? "Waiting to start the analysis…" : "Analysing the incident…"}
          </p>
          <p>This usually takes under 20 seconds. The page updates by itself.</p>
        </div>
      </div>
    );
  } else if (incident.analysis_status === "failed") {
    body = (
      <Alert tone="danger" title="The analysis failed">
        {incident.analysis_error || "No details were recorded."}
      </Alert>
    );
  } else if (error) {
    body = <Alert tone="danger" title="Couldn't load the analysis">{error}</Alert>;
  } else if (!analysis) {
    body = <p className="text-sm text-muted-foreground">This incident hasn&apos;t been analysed.</p>;
  } else if (analysis.llm_reasoning) {
    body = <Markdown>{analysis.llm_reasoning}</Markdown>;
  } else if (incident.needs_review) {
    body = (
      <p className="text-sm text-muted-foreground">
        The quick triage rated this incident low risk but wasn&apos;t sure about it, so a person checks it
        instead. The full AI analysis only runs for unsure low-risk incidents on critical services.
      </p>
    );
  } else {
    body = (
      <p className="text-sm text-muted-foreground">
        The quick triage rated this incident low risk, so the full AI analysis was skipped to save time and cost.
      </p>
    );
  }

  const description = analysis
    ? analysis.analysis_source === "llm"
      ? `Written by ${analysis.model_name ?? "the AI model"}${analysis.llm_latency_ms ? ` in ${(analysis.llm_latency_ms / 1000).toFixed(1)} s` : ""}. Check it before acting.`
      : analysis.analysis_source === "fallback"
        ? "The AI models were unavailable, so this is a rule-based summary."
        : "Quick triage only"
    : "Likely cause and suggested next steps";

  return (
    <Card>
      <CardHeader title="AI analysis" description={description} />
      <CardBody>{body}</CardBody>
    </Card>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right font-medium">{children}</dd>
    </div>
  );
}

function OwnershipCard({
  incident,
  people,
  onChanged,
}: {
  incident: Incident;
  people: Person[] | undefined;
  onChanged: () => void;
}) {
  return (
    <Card>
      <CardHeader title="Who and when" description="Moving an incident to Mitigating assigns it to you" />
      <CardBody className="py-2">
        <dl className="divide-y">
          <Fact label="Assigned to">
            <AssigneeControl incident={incident} people={people} onChanged={onChanged} />
          </Fact>
          {incident.assigned_at ? <Fact label="Assigned">{formatDateTime(incident.assigned_at)}</Fact> : null}
          <Fact label="Opened">{formatDateTime(incident.created_at)}</Fact>
          {incident.acknowledged_at ? <Fact label="Picked up">{formatDateTime(incident.acknowledged_at)}</Fact> : null}
          {incident.resolved_at ? <Fact label="Fixed (review)">{formatDateTime(incident.resolved_at)}</Fact> : null}
          <Fact label="Closed">{incident.closed_at ? formatDateTime(incident.closed_at) : "Not yet"}</Fact>
        </dl>
      </CardBody>
    </Card>
  );
}

function FactsCard({ incident, analysis }: { incident: Incident; analysis: Analysis | undefined }) {
  return (
    <Card>
      <CardHeader title="Triage" />
      <CardBody className="py-2">
        <dl className="divide-y">
          <Fact label="Category">{incident.incident_category ? humanize(incident.incident_category) : "Pending"}</Fact>
          <Fact label="Severity">{incident.severity ?? "Pending"}</Fact>
          {analysis ? (
            <>
              <Fact label="Chance it escalates">{percent(analysis.escalation_noul)}</Fact>
              <Fact label="Category confidence">{percent(analysis.category_confidence)}</Fact>
              <Fact label="Severity confidence">{percent(analysis.severity_confidence)}</Fact>
              <Fact label="Triage questions">
                {analysis.question_set_version === null || analysis.question_set_version === undefined ? (
                  "Not recorded"
                ) : (
                  <Link
                    href={`/triage/questions/${analysis.question_set_version}`}
                    className="underline underline-offset-4"
                  >
                    {versionLabel(analysis.question_set_version)}
                  </Link>
                )}
              </Fact>
            </>
          ) : null}
          <Fact label="Incident id">
            <span className="font-mono text-xs">{incident.id.slice(0, 8)}</span>
          </Fact>
        </dl>
      </CardBody>
    </Card>
  );
}

function RelatedCard({ incident, analysis }: { incident: Incident; analysis: Analysis | undefined }) {
  // What triage was told at the time; the Affected service card shows the map as it is now.
  const dependencies = analysis?.service_context ?? [];
  const affected = analysis?.blast_radius ?? [];
  const cause = incident.probable_cause;
  if (!cause && !incident.grouped_services.length && !dependencies.length && !affected.length) return null;

  return (
    <Card>
      <CardHeader title="Related services" description="From the service map" />
      <CardBody className="space-y-4 text-sm">
        {cause ? (
          <div>
            <p className="text-xs text-muted-foreground">Probable cause</p>
            <p className="font-medium">{cause.name || cause.id}</p>
            <p className="text-xs text-muted-foreground">Shared by the services in this incident</p>
          </div>
        ) : null}
        {incident.grouped_services.length ? (
          <ServiceList title="Related alerts grouped in" items={incident.grouped_services} />
        ) : null}
        {dependencies.length ? (
          <ServiceList
            title={`${incident.service_id} depended on, when analysed`}
            items={dependencies.map((d) => `${d.name ?? d.id ?? "?"}${d.protocol ? ` (${d.protocol})` : ""}`)}
          />
        ) : null}
        {affected.length ? (
          <ServiceList
            title="Could also be affected"
            items={affected.map((s) => `${s.name ?? s.id ?? "?"}${s.hops ? ` · ${s.hops} step${s.hops > 1 ? "s" : ""} away` : ""}`)}
          />
        ) : null}
      </CardBody>
    </Card>
  );
}

function ServiceList({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{title}</p>
      <ul className="mt-1 space-y-0.5">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

function TimelineCard({ events, error }: { events: AuditEvent[] | undefined; error: string | null }) {
  return (
    <Card>
      <CardHeader title="Timeline" description="Everything that happened, oldest first" />
      <CardBody>
        {error ? (
          <p className="text-sm text-destructive">{error}</p>
        ) : !events ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : events.length === 0 ? (
          <p className="text-sm text-muted-foreground">No events yet.</p>
        ) : (
          <ol className="relative space-y-3 border-l pl-4">
            {events.map((event) => {
              const detail = eventDetail(event);
              return (
                <li key={event.id} className="text-sm">
                  <span className="absolute -left-[4.5px] mt-1.5 size-2 rounded-full bg-muted-foreground/50" aria-hidden />
                  <p className="font-medium">{eventLabel(event.event_type)}</p>
                  {detail ? <p className="text-xs break-words text-muted-foreground">{detail}</p> : null}
                  <p className="text-xs text-muted-foreground">
                    {formatDateTime(event.occurred_at, { seconds: true })} · {event.actor}
                  </p>
                </li>
              );
            })}
          </ol>
        )}
      </CardBody>
    </Card>
  );
}
