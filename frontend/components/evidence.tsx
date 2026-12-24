"use client";

// Evidence for an incident (module 9, FR-10): recent deploys, metrics and log
// lines, each tagged E1, E2… so the AI analysis can cite them. The tags in the
// analysis link here (#evidence-E1).

import { useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { KeyTile } from "@/components/key-tile";
import { ChartKey, type ChartMark, MetricChart } from "@/components/metric-chart";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { formatDateTime, formatTimeShort, type Tone } from "@/lib/format";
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

export function whenText(minutes: number | undefined): string {
  if (minutes === undefined) return "";
  if (minutes > 0)
    return minutes >= 120
      ? `${Math.round(minutes / 60)} h before it opened`
      : `${minutes} min before it opened`;
  if (minutes < 0)
    return minutes <= -120
      ? `${Math.round(-minutes / 60)} h after it opened`
      : `${-minutes} min after it opened`;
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

/** The newest deploy that was out before the incident opened. */
export function lastDeployBefore(items: EvidenceItem[], openedAt: string): EvidenceItem | undefined {
  const opened = new Date(openedAt).getTime();
  const time = (i: EvidenceItem) => (i.at ? new Date(i.at).getTime() : Infinity);
  return items
    .filter((i) => i.kind === "deploy" && time(i) <= opened)
    .sort((a, b) => time(b) - time(a))[0];
}

/** How the newest number compares with an hour before the incident opened. */
export function metricChange(item: EvidenceItem): number | null {
  const { before, now, change } = item.data;
  if (now === null || now === undefined) return change ?? null;
  return before ? now / before : null;
}

/** The metrics that are clearly different from an hour before, biggest change first. */
export function changedMetrics(items: EvidenceItem[]): EvidenceItem[] {
  const size = (i: EvidenceItem) => {
    const change = metricChange(i)!;
    return change > 1 ? change : 1 / Math.max(change, 1e-9);
  };
  return items
    .filter((i) => {
      const change = i.kind === "metric" ? metricChange(i) : null;
      return change !== null && (change >= 1.5 || change <= 0.67);
    })
    .sort((a, b) => size(b) - size(a));
}

function Cited() {
  return <Badge tone="info">Cited by the AI</Badge>;
}

/** Facts only: a deploy just before isn't proof that it caused the incident. */
function DeployTable({ items, openedAt, cited }: { items: EvidenceItem[]; openedAt: string; cited: ReadonlySet<string> }) {
  const last = lastDeployBefore(items, openedAt);
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-left text-sm" aria-label="Deploys">
        <thead className="bg-muted/60 text-xs tracking-wide text-muted-foreground uppercase">
          <tr>
            <th scope="col" className="px-4 py-2 font-semibold">Service &amp; version</th>
            <th scope="col" className="px-4 py-2 font-semibold">Deployed</th>
            <th scope="col" className="px-4 py-2 font-semibold">Note</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {items.map((item) => (
            <tr
              key={item.id}
              id={`evidence-${item.id}`}
              aria-label={`Evidence ${item.id}`}
              className="scroll-mt-24 align-top target:bg-sky-50 dark:target:bg-sky-950/60"
            >
              <td className="px-4 py-3">
                <p className="flex flex-wrap items-center gap-2 font-medium">
                  <Tag id={item.id} />
                  {item.title.replace(/ deployed$/, "")}
                </p>
                {item.detail ? <p className="mt-0.5 break-words text-muted-foreground">{item.detail}</p> : null}
                {item.source === "github" || item.url ? (
                  <p className="text-xs text-muted-foreground">
                    {item.source === "github" ? "From GitHub" : null}
                    {item.source === "github" && item.url ? " · " : null}
                    {item.url ? (
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                        className="underline underline-offset-2"
                      >
                        Open
                      </a>
                    ) : null}
                  </p>
                ) : null}
              </td>
              <td className="px-4 py-3">
                <p className="font-medium whitespace-nowrap">{whenText(item.data.minutes_before)}</p>
                <p className="text-xs whitespace-nowrap text-muted-foreground">{formatDateTime(item.at)}</p>
              </td>
              <td className="px-4 py-3">
                <span className="flex flex-wrap gap-1.5">
                  {item === last ? <Badge tone="warning">Last deploy before it opened</Badge> : null}
                  {cited.has(item.id) ? <Cited /> : null}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Same wording as format_value in backend/services/evidence.py. */
export function metricValue(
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

/** The newest number first and highlighted, the older ones and the line under it. */
function MetricRow({
  item,
  marks,
  range,
  cited,
}: {
  item: EvidenceItem;
  marks: ChartMark[];
  range?: [number, number];
  cited: boolean;
}) {
  const { name, unit, before, at_open: atOpen, now, change, series } = item.data;
  if (!name || atOpen === undefined) {
    return (
      <Row item={item}>
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0">{item.title}</p>
          {changeBadge(change)}
          {cited ? <Cited /> : null}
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
        {changeBadge(metricChange(item))}
        {cited ? <Cited /> : null}
      </div>
      <p className="text-muted-foreground">
        {hasNow
          ? `Previously ${metricValue(atOpen, unit)} when it opened, originally ${original}`
          : `Originally ${original}`}
      </p>
      {series ? <MetricChart name={name} points={series} range={range} marks={marks} format={(v) => metricValue(v, unit)} /> : null}
    </Row>
  );
}

function LogRow({ item, more, cited }: { item: EvidenceItem; more: boolean; cited: boolean }) {
  const { count, first_at: first } = item.data;
  return (
    <Row item={item}>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="tabular-nums">
          {first && formatTimeShort(first) !== formatTimeShort(item.at)
            ? `${formatTimeShort(first)} to ${formatTimeShort(item.at)}`
            : formatTimeShort(item.at)}
        </span>
        <span className="flex items-center gap-1.5">
          {cited ? <Cited /> : null}
          {count ? (
            <strong className="text-foreground tabular-nums">
              {count.toLocaleString("en")}
              {more ? " or more" : ""} {count === 1 && !more ? "line" : "lines"}
            </strong>
          ) : null}
        </span>
      </div>
      <p className="mt-1 font-mono text-xs break-all">{item.title}</p>
    </Row>
  );
}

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

const SOURCE_BADGE: Record<EvidenceSource["status"], { text: string; tone: Tone }> = {
  ok: { text: "Checked", tone: "success" },
  none: { text: "Checked, nothing found", tone: "neutral" },
  not_set_up: { text: "Not set up", tone: "warning" },
  failed: { text: "No answer", tone: "danger" },
  timed_out: { text: "No answer", tone: "danger" },
  skipped: { text: "Not looked at", tone: "neutral" },
};

const SOURCE_NAMES = { deploys: "Deploys", metrics: "Metrics (Prometheus)", logs: "Logs (Loki)" } as const;

function logTotal(items: EvidenceItem[], source: EvidenceSource | undefined): string {
  const lines = source?.lines ?? items.reduce((sum, i) => sum + (i.data.count ?? 1), 0);
  return `${lines.toLocaleString("en")}${source?.more ? "+" : ""}`;
}

/** The key numbers, then deploys, logs, metrics and where it all came from. */
function EvidenceBody({
  items,
  sources,
  openedAt,
  gatheredAt,
  cited,
}: {
  items: EvidenceItem[];
  sources: EvidenceSource[];
  openedAt: string;
  gatheredAt?: string;
  cited: ReadonlySet<string>;
}) {
  const of = (kind: EvidenceItem["kind"]) => items.filter((i) => i.kind === kind);
  const [deploys, metrics, logs] = [of("deploy"), of("metric"), of("log")];
  const source = (name: EvidenceSource["source"]) => sources.find((s) => s.source === name);
  const last = lastDeployBefore(items, openedAt);
  const changed = changedMetrics(items);
  const top = changed[0];
  const topNow = top?.data.now ?? top?.data.at_open;
  const kinds = source("logs")?.kinds ?? logs.length;
  const looked = (name: EvidenceSource["source"]) => ["ok", "none"].includes(source(name)?.status ?? "");
  const marks: ChartMark[] = [
    ...deploys.flatMap((d) =>
      d.at ? [{ at: d.at, label: d.title, kind: "deploy" as const }] : [],
    ),
    { at: openedAt, label: "Incident opened", kind: "opened" },
  ];
  const drawn = metrics.flatMap((m) => m.data.series ?? []).map((p) => p[0]);
  const range: [number, number] | undefined = drawn.length > 1 ? [Math.min(...drawn), Math.max(...drawn)] : undefined;
  const onChart = marks.filter((m) => {
    const t = new Date(m.at).getTime() / 1000;
    return range && t >= range[0] && t <= range[1];
  });
  // Without this, a line ending high next to a normal number looks wrong.
  const readLater = range && gatheredAt && new Date(gatheredAt).getTime() / 1000 - range[1] > 600;
  return (
    <>
      <div className="grid gap-4 md:grid-cols-3">
        <KeyTile
          label="Recent deploys"
          value={deploys.length || looked("deploys") ? deploys.length : "Unknown"}
          long={!deploys.length && !looked("deploys")}
          note={last ? `${last.title.replace(/ deployed$/, "")}, ${whenText(last.data.minutes_before)}` : emptyText(source("deploys"))}
        />
        <KeyTile
          label="Metrics that changed"
          value={metrics.length ? `${changed.length} of ${metrics.length}` : "Unknown"}
          long={!metrics.length}
          tone={top && metricChange(top)! > 1 ? "danger" : undefined}
          note={
            top
              ? `Most: ${top.data.name}, ${metricValue(topNow, top.data.unit)} (was ${metricValue(top.data.before, top.data.unit)})`
              : metrics.length
                ? "All about the same as an hour before"
                : emptyText(source("metrics"))
          }
        />
        <KeyTile
          label="Matching log lines"
          value={logs.length || looked("logs") ? logTotal(logs, source("logs")) : "Unknown"}
          long={!logs.length && !looked("logs")}
          note={
            !logs.length
              ? emptyText(source("logs"))
              : source("logs")?.kinds
                ? `${kinds} different ${kinds === 1 ? "message" : "messages"}`
                : "The newest ones only"
          }
        />
      </div>
      <div className="grid items-start gap-6 lg:grid-cols-12">
        <div className="min-w-0 space-y-6 lg:col-span-7">
          <Card aria-label="Deploys">
            <CardHeader
              title="Deploys"
              description={`This service and the ones it depends on. A deploy just before isn't proof that it caused the incident.`}
            />
            <CardBody>
              {deploys.length ? (
                <DeployTable items={deploys} openedAt={openedAt} cited={cited} />
              ) : (
                <p className="text-sm">{emptyText(source("deploys"))}</p>
              )}
            </CardBody>
          </Card>
          <Card aria-label="Logs">
            <CardHeader
              title="Logs"
              description={
                source("logs")?.lines ? `${source("logs")!.detail}. Lines that say the same are counted together.` : "Newest matching lines"
              }
            />
            <CardBody>
              {logs.length ? (
                <ul aria-label="Log lines" className="-mx-2 divide-y">
                  {logs.map((item) => (
                    <LogRow key={item.id} item={item} more={!!source("logs")?.more} cited={cited.has(item.id)} />
                  ))}
                </ul>
              ) : (
                <p className="text-sm">{emptyText(source("logs"))}</p>
              )}
            </CardBody>
          </Card>
        </div>
        <div className="min-w-0 space-y-6 lg:col-span-5">
          <Card aria-label="Metrics">
            <CardHeader title="Metrics" description="Compared with an hour before the incident opened" />
            <CardBody className="space-y-3">
              {onChart.length ? <ChartKey marks={onChart} /> : null}
              {readLater ? (
                <p className="text-xs text-muted-foreground">
                  The lines stop at {formatTimeShort(new Date(range[1] * 1000).toISOString())}. The highlighted numbers were read
                  later, on {formatDateTime(gatheredAt)}.
                </p>
              ) : null}
              {metrics.length ? (
                <ul aria-label="Metric values" className="-mx-2 divide-y">
                  {metrics.map((item) => (
                    <MetricRow key={item.id} item={item} marks={marks} range={range} cited={cited.has(item.id)} />
                  ))}
                </ul>
              ) : (
                <p className="text-sm">{emptyText(source("metrics"))}</p>
              )}
            </CardBody>
          </Card>
          <Card aria-label="Sources">
            <CardHeader title="Where it came from" />
            <CardBody>
              <ul className="space-y-2 text-sm">
                {(["deploys", "metrics", "logs"] as const).map((name) => {
                  const badge = SOURCE_BADGE[source(name)?.status ?? "skipped"];
                  return (
                    <li key={name} className="flex items-center justify-between gap-3">
                      {SOURCE_NAMES[name]}
                      <Badge tone={badge.tone}>{badge.text}</Badge>
                    </li>
                  );
                })}
              </ul>
            </CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}

function gatheredText(row: IncidentEvidence): string {
  const when = formatDateTime(row.gathered_at);
  return row.gathered_by
    ? `Gathered again by ${row.gathered_by} on ${when}`
    : `Gathered with the analysis on ${when}`;
}

export function EvidencePanel({
  rows,
  analysisId,
  error,
  incidentId,
  openedAt,
  citedTags,
  canGather,
  onGathered,
}: {
  rows: IncidentEvidence[] | undefined;
  analysisId: string | undefined;
  /** When the incident opened. */
  openedAt: string;
  /** Tags the AI analysis cites. */
  citedTags: ReadonlySet<string>;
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
      <div className="space-y-6">
        <p className="text-sm text-muted-foreground">
          Nothing gathered yet. Deploys are looked up when the incident is
          analysed; metrics and logs too when the AI analysis runs.
        </p>
        <EvidenceBody items={[]} sources={[]} openedAt={openedAt} cited={new Set()} />
      </div>
    );
  } else {
    body = (
      <div className="space-y-6">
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
        <EvidenceBody
          items={shown.items}
          sources={shown.sources}
          openedAt={openedAt}
          gatheredAt={shown.gathered_at}
          // The tags of a later gathering mean other items.
          cited={shown === cited ? citedTags : new Set()}
        />
      </div>
    );
  }

  return (
    <section aria-label="Evidence" className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Evidence</h2>
          <p className="text-sm text-muted-foreground">
            {shown ? gatheredText(shown) : "Recent deploys, metrics and log lines the AI analysis can cite"}
          </p>
        </div>
        {action}
      </div>
      {gatherError ? <Alert tone="danger">{gatherError}</Alert> : null}
      {body}
    </section>
  );
}
