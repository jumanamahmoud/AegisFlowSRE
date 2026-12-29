"use client";

import { cn } from "cn";
import {
  ArrowLeft,
  BadgeCheck,
  ChevronRight,
  Loader2,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";

import {
  alertingByService,
  impactLayers,
} from "@/components/impact-map";
import {
  AnalysisBadge,
  SeverityBadge,
  StatusBadge,
} from "@/components/incident-badges";
import { ActionsCard, actionHeadline, shownRequests } from "@/components/incident-actions";
import { IncidentAlertsCard } from "@/components/incident-alerts";
import { citationIds, evidenceForAnalysis, EvidencePanel } from "@/components/evidence";
import { IncidentKeyPoints } from "@/components/incident-key-points";
import { AnalysisFeedbackControl } from "@/components/ai-feedback";
import { knowledgeTags, PastIncidentsCard, RunbooksCard } from "@/components/knowledge";
import { Markdown, tagsIn } from "@/components/markdown";
import { PostmortemPanel } from "@/components/postmortem";
import { IncidentInReports } from "@/components/report-leave-out";
import { IncidentPagingCard } from "@/components/oncall";
import { ServiceFactsCard, TierBadge } from "@/components/service-facts";
import { NextStepControl } from "@/components/status-control";
import { TriageCheck } from "@/components/triage-check";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert } from "@/components/ui/field";
import { OwnerControl } from "@/components/assignee-control";
import { ApiError } from "@/lib/api";
import { canChangeIncident, incidentOwner, useAuth, useMe, worksIncidents, writesRunbooks } from "@/lib/auth";
import {
  analysisInProgress,
  dispositionMessage,
  eventDetail,
  eventLabel,
  formatDateTime,
  formatTimeShort,
  incidentRef,
  incidentTitle,
  percent,
  reviewReasonLabel,
  severityLevel,
  severityTone,
  type Tone,
  sourceName,
  timeAgo,
  zoneAbbreviation,
} from "@/lib/format";
import type {
  Analysis,
  AuditEvent,
  Disposition,
  Incident,
  TriagePolicy,
} from "@/lib/types";
import { versionLabel } from "@/lib/questions";
import { INCIDENT_TABS, useIncidentTab } from "@/lib/use-incident-tab";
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
  const people = useQuery("people", () => api.listPeople());

  // Poll quickly while the analysis runs so the result shows up by itself,
  // and slowly otherwise (live push updates come in Phase 6).
  const incidentQuery = useQuery(`incident:${id}`, () => api.getIncident(id), {
    intervalMs: (current) =>
      !current || analysisInProgress(current.analysis_status) ? 3_000 : 15_000,
  });
  const incident = incidentQuery.data;
  const busy = !incident || analysisInProgress(incident.analysis_status);
  // Re-read the analysis and timeline whenever the incident changes.
  const version = incident
    ? `${incident.analysis_status}:${incident.analysis_updated_at}:${incident.updated_at}`
    : "";
  const analyses = useQuery(
    `analyses:${id}:${version}`,
    () => api.getAnalyses(id),
    { enabled: !!incident },
  );
  const evidence = useQuery(
    `evidence:${id}:${version}`,
    () => api.getEvidence(id),
    { enabled: !!incident },
  );
  const knowledge = useQuery(
    `knowledge:${id}:${version}`,
    () => api.incidentKnowledge(id),
    { enabled: !!incident },
  );
  const actions = useQuery(`actions:${id}`, () => api.incidentActions(id), {
    enabled: !!incident,
    // Quicker while someone waits for an approval or a result.
    intervalMs: (now) =>
      now?.requests.some((r) => r.status === "pending" || r.status === "running") ? 4_000 : 15_000,
  });
  const communication = useQuery(`communication:${id}`, () => api.incidentCommunication(id), {
    enabled: !!incident,
    intervalMs: 15_000,
  });
  const timeline = useQuery(`timeline:${id}`, () => api.getTimeline(id), {
    enabled: !!incident,
    intervalMs: busy ? 3_000 : 15_000,
  });

  // For the affected-services picture: which services have active incidents of their own,
  // and the map's names (older analyses saved names, not ids).
  const active = useQuery(
    "active-incidents",
    async () => {
      const lists = await Promise.all(
        (["open", "mitigating", "acknowledged"] as const).map((status) =>
          api.listIncidents({ status, limit: 200 }),
        ),
      );
      return lists.flat();
    },
    { intervalMs: () => 30_000 },
  );
  const services = useQuery("services", () => api.listServices());

  const triage = useQuery("active-question-set", () => api.activeQuestionSet());
  const zone = zoneAbbreviation();

  const serviceId = incident?.service_id ?? "";
  const service = useQuery(
    `service:${serviceId}`,
    () => api.getService(serviceId),
    { enabled: !!serviceId },
  );

  const tab = useIncidentTab(`${!!incident}:${!!evidence.data}:${!!knowledge.data}:${!!analyses.data}:${!!communication.data}`);

  const from = params.get("from");
  const submittedAs = from === "ticket" || from === "alert" ? from : null;
  const submitted = submittedAs
    ? (params.get("d") as Disposition | null)
    : null;

  if (incidentQuery.loading) {
    return (
      <p
        className="py-10 text-center text-sm text-muted-foreground"
        role="status"
      >
        Loading incident…
      </p>
    );
  }
  if (!incident) {
    return (
      <div className="space-y-4">
        <BackLink />
        <Alert tone="danger" title="Couldn't load this incident">
          {incidentQuery.error === "Incident not found"
            ? "There is no incident with this id."
            : incidentQuery.error}
        </Alert>
      </div>
    );
  }

  const latest = analyses.data?.[0];
  const citedTags = tagsIn(latest?.llm_reasoning);
  const waiting = actions.data?.requests.filter((r) => r.status === "pending") ?? [];
  const noActions =
    !!actions.data && !actions.data.actions.length && !shownRequests(actions.data.requests).length;
  const owner = incidentOwner(incident, people.data);
  const refreshAll = () => {
    void incidentQuery.refresh();
    void timeline.refresh();
    void communication.refresh();
  };

  return (
    <div className="space-y-6">
      {submitted ? (
        <Alert
          tone="success"
          title={submittedAs === "ticket" ? "Ticket filed" : "Alert received"}
        >
          {dispositionMessage(
            submitted,
            incident.service_id,
            submittedAs ?? "alert",
          )}
          {submittedAs === "ticket" ? (
            <>
              {" "}
              <Link
                href="/alerts?type=ticket"
                className="font-medium underline"
              >
                All tickets
              </Link>
            </>
          ) : null}
        </Alert>
      ) : null}

      <header className="space-y-4 border-b pb-4">
        <BackLink />
        <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-start">
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className="font-mono text-sm text-muted-foreground"
                title={incident.id}
              >
                {incidentRef(incident)}
              </span>
              <SeverityBadge severity={incident.severity} />
              <StatusBadge status={incident.status} />
              {analysisInProgress(incident.analysis_status) ||
              incident.analysis_status === "failed" ? (
                <AnalysisBadge status={incident.analysis_status} />
              ) : null}
              <span
                className="font-mono text-xs text-muted-foreground"
                title={`${formatDateTime(incident.created_at, { seconds: true })} (${timeAgo(incident.created_at)})`}
              >
                Opened {formatTimeShort(incident.created_at)}
                {zone ? ` ${zone}` : ""}
              </span>
            </div>
            <h1 className="text-3xl font-bold tracking-tight text-balance">
              {incidentTitle(incident)}
            </h1>
            <p className="text-sm text-muted-foreground">
              <span className="font-mono text-foreground">
                {incident.service_id}
              </span>
              {incident.source ? (
                <> · from {sourceName(incident.source)}</>
              ) : null}
              {incident.closed_at ? (
                <> · closed {formatDateTime(incident.closed_at)}</>
              ) : null}
            </p>
            {incidentQuery.error ? (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                Live refresh paused: {incidentQuery.error}
              </p>
            ) : null}
          </div>
          <div className="flex shrink-0 flex-wrap items-start gap-2">
            <OwnerControl
              incident={incident}
              people={people.data}
              onChanged={refreshAll}
            />
            {canChangeIncident(me, incident, people.data) ? (
              <NextStepControl
                incident={incident}
                postmortem={
                  communication.data
                    ? (communication.data.postmortem?.status ?? "none")
                    : communication.error
                      ? undefined
                      : "loading"
                }
                onChanged={refreshAll}
              />
            ) : null}
          </div>
        </div>
        <nav aria-label="Incident views" className="flex flex-wrap gap-1 pt-1">
          {INCIDENT_TABS.map((t) => (
            <a
              key={t.id}
              href={`#${t.id}`}
              aria-current={t.id === tab ? "page" : undefined}
              className={cn(
                "inline-flex items-center gap-2 rounded-lg border px-4 py-1.5 text-sm font-semibold transition-colors",
                t.id === tab
                  ? "border-primary bg-primary text-primary-foreground"
                  : "bg-card text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              {t.label}
              {t.id === "remediation" && waiting.length ? (
                <span className="rounded-full bg-amber-200 px-2 text-xs text-amber-950">{waiting.length} waiting</span>
              ) : null}
            </a>
          ))}
        </nav>
      </header>

      {/* Every tab stays on the page, so nothing half-written is lost by switching. */}
      <div hidden={tab !== "overview"} className="space-y-6">
        {waiting.map((r) => (
          <Alert key={r.id} tone="warning" title="An action is waiting for approval">
            {actionHeadline(r)}.{" "}
            <a href="#remediation" className="font-medium underline underline-offset-4">
              Open Remediation
            </a>
          </Alert>
        ))}
        <IncidentKeyPoints
          incident={incident}
          evidence={
            evidence.data
              ? (evidenceForAnalysis(evidence.data, latest?.id) ?? evidence.data[0] ?? null)
              : evidence.error
                ? null
                : undefined
          }
          knowledge={knowledge.data}
          actions={actions.data}
        />
        <div className="grid items-start gap-6 lg:grid-cols-12">
          <div className="space-y-6 lg:col-span-8">
            <AnalysisCard
              incident={incident}
              analysis={latest}
              error={analyses.error}
              onRequested={refreshAll}
              citations={
                new Set([
                  ...citationIds(evidenceForAnalysis(evidence.data, latest?.id)),
                  ...knowledgeTags(knowledge.data),
                ])
              }
            />
            <TriageCard
              incident={incident}
              analysis={latest}
              tier={service.data?.tier ?? null}
              policy={triage.data?.policy}
              onChanged={refreshAll}
            />
            <IncidentAlertsCard incident={incident} />
          </div>
          <aside className="space-y-6 lg:col-span-4">
            <IncidentPagingCard
              key={`${incident.status}:${incident.severity}`}
              incidentId={incident.id}
            />
            <TimelineCard events={timeline.data} error={timeline.error} />
            <ServiceFactsCard
              serviceId={incident.service_id}
              service={service.data}
              error={service.error}
              // Wait for the analysis, so the picture isn't drawn twice.
              layers={
                analyses.data
                  ? impactLayers(incident, latest, {
                      services: services.data,
                      alertingElsewhere: active.data ? alertingByService(active.data, incident.id) : undefined,
                    })
                  : null
              }
            />
            <IncidentInReports incident={incident} canChange={worksIncidents(me)} onChanged={refreshAll} />
          </aside>
        </div>
      </div>

      <div hidden={tab !== "evidence"}>
        <EvidencePanel
          rows={evidence.data}
          analysisId={latest?.id}
          error={evidence.error}
          incidentId={incident.id}
          openedAt={incident.created_at}
          citedTags={citedTags}
          canGather={worksIncidents(me)}
          onGathered={() => {
            void evidence.refresh();
            void timeline.refresh();
          }}
        />
      </div>

      <div hidden={tab !== "runbooks"}>
        <div className="grid items-start gap-6 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <RunbooksCard
              knowledge={knowledge.data}
              error={knowledge.error}
              canWrite={writesRunbooks(me)}
              people={people.data}
              checkIncidentId={worksIncidents(me) && incident.status !== "closed" ? incident.id : undefined}
              onChecked={() => {
                void knowledge.refresh();
                void timeline.refresh();
              }}
            />
          </div>
          <div className="lg:col-span-5">
            <PastIncidentsCard knowledge={knowledge.data} error={knowledge.error} people={people.data} />
          </div>
        </div>
      </div>

      <div hidden={tab !== "remediation"} className="space-y-6">
        <ActionsCard
          incident={incident}
          data={actions.data}
          error={actions.error}
          people={people.data}
          onChanged={() => {
            void actions.refresh();
            void timeline.refresh();
          }}
        />
        {noActions ? (
          <Card aria-label="Actions">
            <CardHeader title="Actions" />
            <CardBody>
              <p className="text-sm text-muted-foreground">
                No rollback or restart is set up for the services in this incident. An administrator adds them in Settings ›
                Actions.
              </p>
            </CardBody>
          </Card>
        ) : !actions.data && !actions.error ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : null}
      </div>

      <div hidden={tab !== "postmortem"}>
        <PostmortemPanel
          incident={incident}
          events={timeline.data}
          actions={actions.data}
          actionsError={actions.error}
          communication={communication.data}
          communicationError={communication.error}
          isResponder={worksIncidents(me)}
          people={people.data}
          canEdit={worksIncidents(me) && (!owner || owner === me.user_id)}
          onChanged={refreshAll}
        />
      </div>
    </div>
  );
}

function BackLink() {
  return (
    <Link
      href="/alerts"
      className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
    >
      <ArrowLeft className="size-4" aria-hidden />
      Back to Alerts &amp; tickets
    </Link>
  );
}

function AnalysisCard({
  incident,
  analysis,
  error,
  onRequested,
  citations,
}: {
  incident: Incident;
  analysis: Analysis | undefined;
  error: string | null;
  onRequested: () => void;
  /** Tags the analysis may cite (E1, R1, P1…), linked to the card that shows them. */
  citations?: ReadonlySet<string>;
}) {
  const [open, setOpen] = useState(true);
  let body: React.ReactNode;
  if (analysisInProgress(incident.analysis_status)) {
    body = (
      <div
        className="flex items-center gap-3 py-4 text-sm text-muted-foreground"
        role="status"
      >
        <Loader2 className="size-5 animate-spin" aria-hidden />
        <div>
          <p className="font-medium text-foreground">
            {incident.analysis_status === "queued"
              ? "Waiting to start the analysis…"
              : "Analysing the incident…"}
          </p>
          <p>
            This usually takes under 20 seconds. The page updates by itself.
          </p>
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
    body = (
      <Alert tone="danger" title="Couldn't load the analysis">
        {error}
      </Alert>
    );
  } else if (!analysis) {
    body = (
      <p className="text-sm text-muted-foreground">
        This incident hasn&apos;t been analysed.
      </p>
    );
  } else if (analysis.llm_reasoning) {
    body = (
      <>
        <div className="rounded-lg bg-muted/60 p-4">
          <Markdown citations={citations}>{analysis.llm_reasoning}</Markdown>
        </div>
        {analysis.analysis_source === "llm" ? (
          <AnalysisFeedbackControl key={analysis.id} incidentId={incident.id} analysisId={analysis.id} onGiven={onRequested} />
        ) : null}
      </>
    );
  } else if (analysis.analysis_source === "llm") {
    // The AI ran, but its text was deleted later: not the same as skipped.
    body = (
      <p className="text-sm text-muted-foreground">
        The AI&apos;s explanation for this incident was removed.
      </p>
    );
  } else if (incident.needs_review) {
    body = (
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          The quick triage rated this incident low risk but wasn&apos;t sure
          about it, so a person checks it instead. The full AI analysis only
          runs by itself for unsure low-risk incidents on critical services.
        </p>
        <RequestAiButton incident={incident} onRequested={onRequested} />
      </div>
    );
  } else {
    body = (
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          The quick triage rated this incident low risk, so the full AI analysis
          was skipped to save time and cost.
        </p>
        <RequestAiButton incident={incident} onRequested={onRequested} />
      </div>
    );
  }

  const description = analysis ? (
    analysis.analysis_source === "llm" ? (
      <span className="font-mono text-xs">
        {[
          analysis.model_name ?? "AI model",
          analysis.llm_latency_ms
            ? `${(analysis.llm_latency_ms / 1000).toFixed(1)}s`
            : null,
          analysis.question_set_version
            ? `Question set v${analysis.question_set_version}`
            : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
    ) : analysis.analysis_source === "fallback" ? (
      "The AI models were unavailable, so this is a rule-based summary."
    ) : (
      "Quick triage only"
    )
  ) : (
    "Likely cause and suggested next steps"
  );

  return (
    <Card>
      <CardHeader
        title="AI analysis"
        description={description}
        action={
          analysis?.llm_reasoning && !analysisInProgress(incident.analysis_status) ? (
            <span className="flex flex-wrap items-center gap-2">
              {analysis.analysis_source === "llm" ? (
                <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
                  Check it before acting
                </span>
              ) : null}
              <Button variant="outline" size="sm" aria-expanded={open} aria-controls="ai-analysis" onClick={() => setOpen(!open)}>
                <ChevronRight className={cn("transition-transform", open && "rotate-90")} aria-hidden />
                {open ? "Hide" : "Show"}
              </Button>
            </span>
          ) : null
        }
      />
      {/* Only the AI's text can be closed, never a problem or a question. */}
      <div id="ai-analysis" hidden={!open && !!analysis?.llm_reasoning && incident.analysis_status === "completed"}>
        <CardBody>{body}</CardBody>
      </div>
      {open ? null : <div className="h-4" />}
    </Card>
  );
}

/** FR-45: run the AI analysis on an incident the triage rule skipped. */
function RequestAiButton({
  incident,
  onRequested,
}: {
  incident: Incident;
  onRequested: () => void;
}) {
  const { api } = useAuth();
  const me = useMe();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!worksIncidents(me) || incident.status === "closed") return null;

  async function request() {
    setSending(true);
    setError(null);
    try {
      await api.requestAiAnalysis(incident.id);
      onRequested();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.detail
          : "Couldn't start the AI analysis.",
      );
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="space-y-1">
      <Button
        variant="outline"
        size="sm"
        disabled={sending}
        onClick={() => void request()}
      >
        <Sparkles aria-hidden />
        {sending ? "Starting…" : "Run the AI analysis anyway"}
      </Button>
      <p className="text-xs text-muted-foreground">
        Takes up to 20 seconds and uses the AI service.
      </p>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function Tile({
  label,
  children,
  title,
}: {
  label: string;
  children: React.ReactNode;
  title?: string;
}) {
  return (
    <div
      className="flex flex-col gap-1 rounded-lg bg-muted/60 p-3"
      title={title}
    >
      <dt className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        {label}
      </dt>
      <dd className="font-mono text-sm">{children}</dd>
    </div>
  );
}

/** Every severity level gets its own colour in the triage tile, Low included. */
const TRIAGE_SEVERITY_TONE: Record<string, Tone> = {
  critical: "danger",
  high: "warning",
  moderate: "info",
  medium: "info",
  low: "success",
};

/** Quick triage (FR-5, FR-14, FR-44): what it decided, how sure it was, and checking or correcting it. */
function TriageCard({
  incident,
  analysis,
  tier,
  policy,
  onChanged,
}: {
  incident: Incident;
  analysis: Analysis | undefined;
  tier: string | null;
  policy: TriagePolicy | undefined;
  onChanged: () => void;
}) {
  // A person's correction replaces triage's answer on the incident; show what triage said too.
  const corrected = !!incident.triage_corrected_at;
  const catChanged =
    corrected &&
    !!analysis?.incident_category &&
    analysis.incident_category !== incident.incident_category;
  const sevChanged =
    corrected &&
    !!analysis?.severity &&
    analysis.severity !== incident.severity;
  const confidences = [
    analysis?.category_confidence,
    analysis?.severity_confidence,
  ].filter((c): c is number => typeof c === "number");
  const confidence = confidences.length ? Math.min(...confidences) : null;
  const minimum = policy
    ? Math.min(policy.min_category_confidence, policy.min_severity_confidence)
    : 0.6;
  const level = severityLevel(incident.severity);
  const review = incident.needs_review;
  const asked = incident.review_reasons?.length
    ? incident.review_reasons.map(reviewReasonLabel)
    : [];
  const version = analysis?.question_set_version;

  return (
    <section
      id="triage"
      aria-label="Quick triage"
      className={cn(
        "scroll-mt-24 rounded-xl border bg-card shadow-xs",
        review &&
          "border-amber-300 ring-1 ring-amber-300 dark:border-amber-700 dark:ring-amber-700",
      )}
    >
      <CardHeader
        title="Quick triage"
        description={
          analysis ? (
            <>
              Rated with{" "}
              {version === null || version === undefined ? (
                "questions not recorded"
              ) : (
                <Link
                  href={`/triage/questions/${version}`}
                  className="underline underline-offset-4"
                >
                  {versionLabel(version)}
                </Link>
              )}
              {tier ? ` and the facts for ${incident.service_id}` : ""}.
            </>
          ) : (
            "Waiting for the quick triage."
          )
        }
        action={
          confidence !== null ? (
            <span
              title={`Category ${percent(analysis?.category_confidence)} · severity ${percent(analysis?.severity_confidence)}`}
            >
              <Badge tone={confidence >= minimum ? "success" : "warning"}>
                {confidence >= minimum ? (
                  <BadgeCheck aria-hidden />
                ) : (
                  <TriangleAlert aria-hidden />
                )}
                {percent(confidence)} confidence
              </Badge>
            </span>
          ) : null
        }
      />
      <CardBody className="space-y-4">
        {review ? (
          <div className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/50 dark:text-amber-100">
            <p className="font-semibold">
              This incident needs a person to check it
            </p>
            <p>
              The quick triage wasn&apos;t sure
              {asked.length ? `: ${asked.join("; ")}` : ""}. Confirm it if
              it&apos;s right, or correct the category or severity.
            </p>
          </div>
        ) : null}
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Tile label="Category">
            {incident.incident_category ?? "pending"}
            {catChanged ? (
              <TriageSaid value={analysis!.incident_category} />
            ) : null}
          </Tile>
          <Tile label="Severity">
            {incident.severity ? (
              <Badge
                tone={
                  TRIAGE_SEVERITY_TONE[
                    (incident.severity ?? "").toLowerCase()
                  ] ?? severityTone(incident.severity)
                }
                className="w-fit font-sans"
              >
                {`${level ?? ""} ${incident.severity}`.trim()}
              </Badge>
            ) : (
              "pending"
            )}
            {sevChanged ? <TriageSaid value={analysis!.severity} /> : null}
          </Tile>
          <Tile
            label="Chance it escalates"
            title="Above the threshold, it goes to the AI analysis"
          >
            {analysis ? (
              <span className="tabular-nums">
                {percent(analysis.escalation_noul)}
                {policy ? (
                  <span className="text-muted-foreground">
                    {" "}
                    (≥{percent(policy.escalation_threshold)})
                  </span>
                ) : null}
              </span>
            ) : (
              "pending"
            )}
          </Tile>
          <Tile label="Service tier">
            <span className="font-sans">
              <TierBadge tier={tier} />
            </span>
          </Tile>
        </dl>
        {!review && asked.length && incident.reviewed_at ? (
          <p className="text-xs text-muted-foreground">
            Checked by {incident.reviewed_by ?? "a person"} on{" "}
            {formatDateTime(incident.reviewed_at)}.
          </p>
        ) : null}
        <TriageCheck incident={incident} onChanged={onChanged} />
      </CardBody>
    </section>
  );
}

function TriageSaid({ value }: { value: string }) {
  return (
    <span className="block font-sans text-xs text-muted-foreground">
      triage said {value}
    </span>
  );
}

function TimelineCard({
  events,
  error,
}: {
  events: AuditEvent[] | undefined;
  error: string | null;
}) {
  const newestFirst = events ? [...events].reverse() : undefined;
  const latest = newestFirst?.[0];
  return (
    <Card>
      <details className="group">
        <summary
          className="flex cursor-pointer list-none items-start justify-between gap-3 px-5 py-4 [&::-webkit-details-marker]:hidden"
          aria-label="Timeline"
        >
          <span className="flex min-w-0 items-start gap-2">
            <ChevronRight
              className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
              aria-hidden
            />
            <span className="min-w-0">
              <span className="block font-semibold">Timeline</span>
              <span className="block text-xs text-muted-foreground">
                {error
                  ? "Couldn't load it"
                  : !newestFirst
                    ? "Loading…"
                    : newestFirst.length === 0
                      ? "No events yet"
                      : `${newestFirst.length} event${newestFirst.length === 1 ? "" : "s"} · latest: ${eventLabel(latest!.event_type)}, ${formatDateTime(latest!.occurred_at)}`}
              </span>
            </span>
          </span>
          <span className="shrink-0 text-xs font-medium text-muted-foreground">
            Newest first · can&apos;t be edited
          </span>
        </summary>
        <CardBody className="border-t pt-4">
          {error ? (
            <p className="text-sm text-destructive">{error}</p>
          ) : !newestFirst ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : newestFirst.length === 0 ? (
            <p className="text-sm text-muted-foreground">No events yet.</p>
          ) : (
            <ol
              className="relative space-y-4 border-l pl-4"
              aria-label="Timeline events"
            >
              {newestFirst.map((event) => {
                const detail = eventDetail(event);
                return (
                  <li key={event.id} className="text-sm">
                    <span
                      className="absolute -left-[4.5px] mt-1.5 size-2 rounded-full bg-muted-foreground/50"
                      aria-hidden
                    />
                    <p className="font-mono text-xs text-muted-foreground tabular-nums">
                      {formatDateTime(event.occurred_at, { seconds: true })}
                    </p>
                    <p className="font-medium">
                      {eventLabel(event.event_type)}
                    </p>
                    {detail ? (
                      <p className="text-xs break-words text-muted-foreground">
                        {detail}
                      </p>
                    ) : null}
                    <p className="text-xs text-muted-foreground">
                      by {event.actor}
                    </p>
                  </li>
                );
              })}
            </ol>
          )}
        </CardBody>
      </details>
    </Card>
  );
}
