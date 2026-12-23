"use client";

// Evidence for an incident (module 9, FR-10): recent deploys, metrics and log
// lines, each tagged E1, E2… so the AI analysis can cite them. The tags in the
// analysis link here (#evidence-E1).

import { useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { formatDateTime, formatTimeShort } from "@/lib/format";
import type {
  EvidenceItem,
  EvidenceSource,
  IncidentEvidence,
} from "@/lib/types";

/** The gathering the analysis cites (same analysis id), else the newest. */
export function evidenceForAnalysis(
  rows: IncidentEvidence[] | undefined,
  analysisId: string | undefined,
): IncidentEvidence | undefined {
  if (!rows?.length) return undefined;
  return (
    (analysisId && rows.find((r) => r.analysis_id === analysisId)) || undefined
  );
}

export function citationIds(
  row: IncidentEvidence | undefined,
): ReadonlySet<string> {
  return new Set((row?.items ?? []).map((i) => i.id));
}

function whenText(minutes: number | undefined): string {
  if (minutes === undefined) return "";
  if (minutes > 0)
    return minutes >= 120
      ? `${Math.round(minutes / 60)} h before it opened`
      : `${minutes} min before it opened`;
  if (minutes < 0) return `${-minutes} min after it opened`;
  return "as it opened";
}

function changeBadge(change: number | null | undefined) {
  if (change === null || change === undefined) return null;
  if (change >= 1.5) {
    const text =
      change >= 10 ? `×${Math.round(change)}` : `×${change.toFixed(1)}`;
    return <Badge tone={change >= 3 ? "danger" : "warning"}>{text}</Badge>;
  }
  if (change <= 0.67) return <Badge tone="info">Lower</Badge>;
  return <Badge>Steady</Badge>;
}

function Tag({ id }: { id: string }) {
  return (
    <span className="inline-flex h-5 shrink-0 items-center rounded bg-sky-100 px-1.5 font-mono text-[11px] font-semibold text-sky-800 dark:bg-sky-950 dark:text-sky-200">
      {id}
    </span>
  );
}

function Row({
  item,
  children,
}: {
  item: EvidenceItem;
  children: React.ReactNode;
}) {
  return (
    <li
      id={`evidence-${item.id}`}
      aria-label={`Evidence ${item.id}`}
      className="flex scroll-mt-24 gap-3 rounded-md px-2 py-2 target:bg-sky-50 target:ring-2 target:ring-sky-300 dark:target:bg-sky-950/60"
    >
      <Tag id={item.id} />
      <div className="min-w-0 flex-1 text-sm">{children}</div>
    </li>
  );
}

function DeployRow({ item }: { item: EvidenceItem }) {
  return (
    <Row item={item}>
      <p className="font-medium">
        {item.title}
        <span className="font-normal text-muted-foreground">
          {" "}
          · {whenText(item.data.minutes_before)}
        </span>
      </p>
      {item.detail ? (
        <p className="break-words text-muted-foreground">{item.detail}</p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {formatDateTime(item.at)}
        {item.source === "github" ? " · from GitHub" : null}
        {item.url ? (
          <>
            {" · "}
            <a
              href={item.url}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="underline underline-offset-2"
            >
              Open
            </a>
          </>
        ) : null}
      </p>
    </Row>
  );
}

/** Same wording as format_value in backend/services/evidence.py. */
function metricValue(
  value: number | null | undefined,
  unit: string | null | undefined,
): string {
  if (value === null || value === undefined) return "no data";
  switch (unit) {
    case "ratio":
      return `${(value * 100).toFixed(1)}%`;
    case "percent":
      return `${value.toFixed(1)}%`;
    case "ms":
      return `${value.toFixed(0)} ms`;
    case "s":
      return `${value.toFixed(2)} s`;
    case "per_second":
      return `${value.toFixed(1)}/s`;
    case "count":
      return value.toFixed(0);
    default:
      return String(Number(value.toPrecision(3)));
  }
}

/** The newest number first and highlighted, the older ones under it. */
function MetricRow({ item }: { item: EvidenceItem }) {
  const { name, unit, before, at_open: atOpen, now, change } = item.data;
  if (!name || atOpen === undefined) {
    return (
      <Row item={item}>
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0">{item.title}</p>
          {changeBadge(change)}
        </div>
      </Row>
    );
  }
  const hasNow = now !== null && now !== undefined;
  // "Originally" is the value an hour before the incident opened.
  const original = metricValue(before, unit);
  return (
    <Row item={item}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0">
          {name}:{" "}
          <mark className="rounded bg-amber-100 px-1.5 py-0.5 font-semibold text-amber-950 dark:bg-amber-900/60 dark:text-amber-50">
            {metricValue(hasNow ? now : atOpen, unit)}
          </mark>
          {hasNow ? null : " when it opened"}
        </p>
        {/* How the highlighted number compares with an hour before. */}
        {changeBadge(hasNow ? (before ? now / before : null) : change)}
      </div>
      <p className="text-muted-foreground">
        {hasNow
          ? `Previously ${metricValue(atOpen, unit)} when it opened, originally ${original}`
          : `Originally ${original}`}
      </p>
    </Row>
  );
}

function LogRow({ item }: { item: EvidenceItem }) {
  return (
    <Row item={item}>
      <p className="break-all font-mono text-xs">
        <span className="text-muted-foreground">
          {formatTimeShort(item.at)}{" "}
        </span>
        {item.title}
      </p>
    </Row>
  );
}

const GROUPS = [
  { kind: "deploy", source: "deploys", title: "Deploys", Comp: DeployRow },
  { kind: "metric", source: "metrics", title: "Metrics", Comp: MetricRow },
  { kind: "log", source: "logs", title: "Logs", Comp: LogRow },
] as const;

/** Why a group is empty, in plain words. */
function emptyText(source: EvidenceSource | undefined): string {
  switch (source?.status) {
    case undefined:
      return "Not looked at yet.";
    case "skipped":
      return "Not looked at: the AI analysis didn't run.";
    case "not_set_up":
      return source.source === "deploys"
        ? source.detail
        : `Not set up. ${source.detail}`;
    case "failed":
    case "timed_out":
      return `Couldn't be checked: ${source.detail}`;
    default:
      return source?.detail || "Nothing found.";
  }
}

/** Deploys, Metrics and Logs, always in that order and always all three. */
function EvidenceGroups({
  items,
  sources,
}: {
  items: EvidenceItem[];
  sources: EvidenceSource[];
}) {
  return GROUPS.map(({ kind, source, title, Comp }) => {
    const found = items.filter((i) => i.kind === kind);
    return (
      <section key={kind} aria-label={title} className="space-y-1">
        <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {title}
        </h3>
        {found.length ? (
          <ul aria-label={title} className="-mx-2">
            {found.map((item) => (
              <Comp key={item.id} item={item} />
            ))}
          </ul>
        ) : (
          <p className="text-sm">
            {emptyText(sources.find((s) => s.source === source))}
          </p>
        )}
      </section>
    );
  });
}

function gatheredText(row: IncidentEvidence): string {
  const when = formatDateTime(row.gathered_at);
  return row.gathered_by
    ? `Gathered again by ${row.gathered_by} on ${when}`
    : `Gathered with the analysis on ${when}`;
}

export function EvidenceCard({
  rows,
  analysisId,
  error,
  incidentId,
  canGather,
  onGathered,
}: {
  rows: IncidentEvidence[] | undefined;
  analysisId: string | undefined;
  error: string | null;
  incidentId: string;
  canGather: boolean;
  onGathered: () => void;
}) {
  const { api } = useAuth();
  const cited = evidenceForAnalysis(rows, analysisId);
  const newest = rows?.[0];
  const [showNewest, setShowNewest] = useState(false);
  const [gathering, setGathering] = useState(false);
  const [gatherError, setGatherError] = useState<string | null>(null);
  const newer = cited && newest && newest.id !== cited.id ? newest : undefined;
  const shown = (showNewest && newer) || cited || newest;

  // A citation in the analysis points at the gathering the analysis saw.
  useEffect(() => {
    const onHash = () => {
      if (window.location.hash.startsWith("#evidence-")) setShowNewest(false);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  async function gather() {
    setGathering(true);
    setGatherError(null);
    try {
      await api.gatherEvidence(incidentId);
      setShowNewest(true);
      onGathered();
    } catch (e) {
      setGatherError(
        e instanceof ApiError ? e.message : "Couldn't gather the evidence.",
      );
    } finally {
      setGathering(false);
    }
  }

  const action = canGather ? (
    <Button size="sm" variant="outline" onClick={gather} disabled={gathering}>
      {gathering ? "Gathering…" : "Gather again"}
    </Button>
  ) : null;

  let body: React.ReactNode;
  if (error && !rows) {
    body = (
      <Alert tone="danger" title="Couldn't load the evidence">
        {error}
      </Alert>
    );
  } else if (!rows) {
    body = <p className="text-sm text-muted-foreground">Loading…</p>;
  } else if (!shown) {
    body = (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Nothing gathered yet. Deploys are looked up when the incident is
          analysed; metrics and logs too when the AI analysis runs.
        </p>
        <EvidenceGroups items={[]} sources={[]} />
      </div>
    );
  } else {
    body = (
      <div className="space-y-4">
        {newer ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/60 px-3 py-2 text-sm">
            {showNewest ? (
              <>
                <span>
                  Showing the newest gathering. The AI analysis cites the one
                  from {formatDateTime(cited?.gathered_at)}.
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setShowNewest(false)}
                >
                  Show what the analysis saw
                </Button>
              </>
            ) : (
              <>
                <span>{gatheredText(newer)}.</span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setShowNewest(true)}
                >
                  Show the newest
                </Button>
              </>
            )}
          </div>
        ) : null}
        {shown.scope === "deploys" ? (
          <p className="text-sm text-muted-foreground">
            Only deploys were looked at, because the AI analysis didn&apos;t
            run.
            {canGather
              ? " Gather again to look at metrics and logs too."
              : null}
          </p>
        ) : null}
        <EvidenceGroups items={shown.items} sources={shown.sources} />
      </div>
    );
  }

  return (
    <Card aria-label="Evidence">
      <CardHeader
        title="Evidence"
        description={
          shown
            ? gatheredText(shown)
            : "Recent deploys, metrics and log lines the AI analysis can cite"
        }
        action={action}
      />
      <CardBody className="space-y-3">
        {gatherError ? <Alert tone="danger">{gatherError}</Alert> : null}
        {body}
      </CardBody>
    </Card>
  );
}
