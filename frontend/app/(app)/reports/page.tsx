"use client";

// Reports (FR-27): how quickly incidents are picked up and fixed, how many there
// are, how often paging escalates, and how the triage is doing. Nothing about
// individual people.

import { cn } from "cn";
import { Download } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { ColumnChart, type Column } from "@/components/column-chart";
import { SeverityBadge } from "@/components/incident-badges";
import { KeyTile } from "@/components/key-tile";
import { LeaveOutButton } from "@/components/report-leave-out";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert, Field, Input, Select } from "@/components/ui/field";
import { useAuth, useMe, worksIncidents } from "@/lib/auth";
import { dateToLocalInput, formatDateTime, incidentTitle, secondsText } from "@/lib/format";
import { usePreferences, viewerTimeZone } from "@/lib/preferences";
import { download, reportCsv } from "@/lib/report-csv";
import type { Report, ReportBucket, ReportPeriod, ReportSummary, ReportTimes } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

const PERIODS = { "7": "Last 7 days", "30": "Last 30 days", "90": "Last 90 days", custom: "Choose dates" };
type Choice = keyof typeof PERIODS;
const FIRST_ROWS = 20;

const incidents = (n: number) => `${n} ${n === 1 ? "incident" : "incidents"}`;
const days = (n: number) => (n === 1 ? "day" : `${n} days`);

/** "7 – 13 Dec 2026", "30 Nov – 6 Dec 2026" or "7 Dec 2026". The same in every time zone. */
function daysText(from: string, to: string, year = true): string {
  const say = (day: string, o: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...o }).format(new Date(`${day}T00:00:00Z`));
  const last = say(to, { day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}) });
  if (from === to) return last;
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  return `${say(from, { day: "numeric", ...(sameMonth ? {} : { month: "short" }), ...(year && !sameYear ? { year: "numeric" } : {}) })} – ${last}`;
}

function TimeTile({ label, now, before, length }: { label: string; now: ReportTimes; before: ReportTimes; length: number }) {
  return (
    <KeyTile
      label={label}
      value={now.count ? secondsText(now.median_seconds) : "No times yet"}
      long={!now.count}
      note={
        <>
          {now.count > 1 ? (
            <span className="block">
              Median of {incidents(now.count)}. Slowest: {secondsText(now.slowest_seconds)} (
              <Link href={`/incidents/${now.slowest_id}`} className="underline underline-offset-4">
                {now.slowest_ref}
              </Link>
              )
            </span>
          ) : now.count ? (
            <span className="block">From 1 incident</span>
          ) : null}
          <span className="block">
            {before.count ? `${secondsText(before.median_seconds)} in the ${days(length)} before` : `None in the ${days(length)} before`}
          </span>
        </>
      }
    />
  );
}

/** What the medians leave out, said next to them. */
function StillWaiting({ totals }: { totals: ReportSummary }) {
  const parts = [
    totals.not_picked_up ? `${incidents(totals.not_picked_up)} not picked up yet` : null,
    totals.not_fixed ? `${incidents(totals.not_fixed)} picked up but not fixed yet` : null,
  ].filter(Boolean);
  if (!parts.length) return null;
  return <Alert tone="warning">{parts.join(", and ")}. They have no time to count, so the times above don&apos;t include them.</Alert>;
}

function Trends({ report }: { report: Report }) {
  const label = (b: ReportBucket) => daysText(b.from, b.to, false);
  const times = (of: "pick_up" | "fix"): Column[] =>
    report.buckets.map((b) => ({ label: label(b), value: b[of].median_seconds, note: incidents(b[of].count) }));
  const each = report.by === "day" ? "day" : "week";
  return (
    <Card aria-label="Over time">
      <CardHeader title="Over time" description={`Each ${each}, by when the incident opened`} />
      <CardBody className="space-y-4">
        <div className="grid gap-x-8 gap-y-6 lg:grid-cols-3">
          <div>
            <h3 className="text-sm font-semibold">Incidents opened</h3>
            <ColumnChart name="Incidents opened" columns={report.buckets.map((b) => ({ label: label(b), value: b.opened }))} format={incidents} />
          </div>
          <div>
            <h3 className="text-sm font-semibold">Median time to pick up</h3>
            <ColumnChart name="Median time to pick up" columns={times("pick_up")} format={secondsText} />
          </div>
          <div>
            <h3 className="text-sm font-semibold">Median time to fix</h3>
            <ColumnChart name="Median time to fix" columns={times("fix")} format={secondsText} />
          </div>
        </div>
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">Show as a table</summary>
          <Table head={[each === "day" ? "Day" : "Week", "Incidents", "Time to pick up", "Time to fix"]} className="mt-3">
            {report.buckets.map((b) => (
              <tr key={b.from}>
                <td className={cell}>{label(b)}</td>
                <td className={cell}>{b.opened}</td>
                <td className={cell}>{secondsText(b.pick_up.median_seconds)}</td>
                <td className={cell}>{secondsText(b.fix.median_seconds)}</td>
              </tr>
            ))}
          </Table>
        </details>
      </CardBody>
    </Card>
  );
}

const cell = "px-3 py-2.5 align-top";

function Table({ head, className, children }: { head: string[]; className?: string; children: React.ReactNode }) {
  return (
    <div className={cn("relative overflow-x-auto rounded-lg border", className)}>
      <table className="w-full text-left text-sm tabular-nums">
        <thead className="border-b bg-muted/50 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          <tr>
            {head.map((h) => (
              <th key={h} scope="col" className="px-3 py-2 whitespace-nowrap">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y">{children}</tbody>
      </table>
    </div>
  );
}

function Groups({ title, first, groups, code }: { title: string; first: string; groups: Report["services"]; code?: boolean }) {
  return (
    <Card aria-label={title}>
      <CardHeader title={title} description="Median times" />
      <CardBody>
        <Table head={[first, "Incidents", "To pick up", "To fix", "Escalated"]}>
          {groups.map((g) => (
            <tr key={g.name}>
              <td className={cn(cell, code && "font-mono text-xs")}>{g.name}</td>
              <td className={cell}>{g.opened}</td>
              <td className={cn(cell, "whitespace-nowrap")}>{secondsText(g.pick_up.median_seconds)}</td>
              <td className={cn(cell, "whitespace-nowrap")}>{secondsText(g.fix.median_seconds)}</td>
              <td className={cn(cell, "whitespace-nowrap")}>{g.paged ? `${g.escalated} of ${g.paged} paged` : "–"}</td>
            </tr>
          ))}
        </Table>
      </CardBody>
    </Card>
  );
}

const share = (part: number, whole: number) => (whole ? ` (${Math.round((part / whole) * 100)}%)` : "");

function Triage({ totals }: { totals: ReportSummary }) {
  const lines = [
    ["AI analysis ran", `${totals.ai_ran} of ${totals.triaged}${share(totals.ai_ran, totals.triaged)}`, "Of the incidents the quick triage rated. The rest were low risk, or no AI model was available."],
    ["Triage corrected by a person", String(totals.corrected), "The type of problem or the severity was changed."],
    [
      "Serious, but rated too low",
      String(totals.rated_low),
      totals.rated_low
        ? `A person raised them to High or Critical. ${totals.rated_low_without_ai || "None"} of them went without an AI analysis.`
        : "Nobody had to raise one to High or Critical.",
    ],
  ];
  return (
    <Card aria-label="Triage and AI">
      <CardHeader title="Triage and AI" description="Whether the automatic rating can be trusted" />
      <CardBody>
        <dl className="grid gap-4 sm:grid-cols-3">
          {lines.map(([name, value, note]) => (
            <div key={name} className="rounded-lg bg-muted/60 p-4">
              <dt className="text-sm font-medium">{name}</dt>
              <dd className="mt-1 text-xl font-bold tracking-tight">{value}</dd>
              <dd className="mt-1 text-xs text-muted-foreground">{note}</dd>
            </div>
          ))}
        </dl>
      </CardBody>
    </Card>
  );
}

function IncidentList({ report, canChange, onChanged }: { report: Report; canChange: boolean; onChanged: () => void }) {
  const [all, setAll] = useState(false);
  const rows = all ? report.incidents : report.incidents.slice(0, FIRST_ROWS);
  return (
    <Card aria-label="Incidents in this report">
      <CardHeader
        title="Incidents in this report"
        description={canChange ? "Leave out the ones that were only a test, so they don't change the numbers." : "Newest first"}
      />
      <CardBody className="space-y-3">
        <Table head={["Incident", "Severity", "Opened", "To pick up", "To fix", "Paging", ...(canChange ? ["In the report"] : [])]}>
          {rows.map((i) => (
            <tr key={i.id} className={cn(i.left_out && "text-muted-foreground")}>
              <td className={cn(cell, "min-w-56")}>
                <Link href={`/incidents/${i.id}`} className="font-mono text-xs underline underline-offset-4">
                  {i.ref}
                </Link>{" "}
                {i.left_out ? <Badge tone="neutral">Left out</Badge> : null}
                <span className="block break-words">{incidentTitle(i)}</span>
                <span className="block font-mono text-xs text-muted-foreground">{i.service_id}</span>
              </td>
              <td className={cell}>{i.severity === "Not rated" ? i.severity : <SeverityBadge severity={i.severity} />}</td>
              <td className={cn(cell, "whitespace-nowrap")}>{formatDateTime(i.opened_at)}</td>
              <td className={cn(cell, "whitespace-nowrap")}>{i.pick_up_seconds === null ? "Not yet" : secondsText(i.pick_up_seconds)}</td>
              <td className={cn(cell, "whitespace-nowrap")}>{i.fix_seconds === null ? "Not yet" : secondsText(i.fix_seconds)}</td>
              <td className={cn(cell, "whitespace-nowrap")}>{i.escalated ? "Escalated" : i.paged ? "Paged" : "–"}</td>
              {canChange ? (
                <td className={cell}>
                  <LeaveOutButton incidentId={i.id} name={i.ref} leftOut={i.left_out} onChanged={onChanged} />
                </td>
              ) : null}
            </tr>
          ))}
        </Table>
        {rows.length < report.incidents.length ? (
          <Button variant="outline" size="sm" onClick={() => setAll(true)}>
            Show all {report.incidents.length}
          </Button>
        ) : null}
      </CardBody>
    </Card>
  );
}

function Content({ report, canChange, onChanged }: { report: Report; canChange: boolean; onChanged: () => void }) {
  const { totals, before } = report;
  const length = report.days;
  return (
    <>
      <p className="text-sm text-muted-foreground">
        Incidents opened {daysText(report.from, report.to)}, compared with the {days(length)} before.
        {report.left_out ? ` ${incidents(report.left_out)} left out.` : ""}
      </p>
      {totals.opened ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <KeyTile label="Incidents opened" value={totals.opened} note={`${before.opened} in the ${days(length)} before`} />
            <TimeTile label="Time to pick up" now={totals.pick_up} before={before.pick_up} length={length} />
            <TimeTile label="Time to fix" now={totals.fix} before={before.fix} length={length} />
            <KeyTile
              label="Escalated"
              value={totals.paged ? `${totals.escalated} of ${totals.paged}` : "Nobody was paged"}
              long={!totals.paged}
              note={
                <>
                  {totals.paged ? <span className="block">Paged incidents that nobody picked up at the first step</span> : null}
                  <span className="block">
                    {before.paged ? `${before.escalated} of ${before.paged} in the ${days(length)} before` : `Nobody was paged in the ${days(length)} before`}
                  </span>
                </>
              }
            />
          </div>
          <StillWaiting totals={totals} />
          <Trends report={report} />
          <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-2">
            <Groups title="By service" first="Service" groups={report.services} code />
            <Groups title="By severity" first="Severity" groups={report.severities} />
          </div>
          <Triage totals={totals} />
        </>
      ) : (
        <p className="rounded-xl border bg-card px-5 py-10 text-center text-sm text-muted-foreground">
          {report.left_out ? "Every incident in these days is left out." : "No incidents were opened in these days."}
        </p>
      )}
      {report.incidents.length ? <IncidentList report={report} canChange={canChange} onChanged={onChanged} /> : null}
    </>
  );
}

export default function ReportsPage() {
  const { api } = useAuth();
  const me = useMe();
  usePreferences(); // the days follow the time zone chosen in Settings
  const zone = viewerTimeZone();
  const [choice, setChoice] = useState<Choice>("30");
  const today = dateToLocalInput(new Date()).slice(0, 10);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState(today);
  const period: ReportPeriod = choice === "custom" ? { from, to } : { days: Number(choice) };
  const ready = choice !== "custom" || (!!from && !!to);
  const query = useQuery(`report:${JSON.stringify(period)}:${zone}`, () => api.report(period, zone), { enabled: ready });
  const report = query.data;
  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-end">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Reports</h1>
          <p className="mt-1 text-sm text-muted-foreground">How quickly incidents are picked up and fixed, and how often paging escalates.</p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Period" htmlFor="report-period">
            <Select id="report-period" className="w-auto" value={choice} onChange={(e) => setChoice(e.target.value as Choice)}>
              {(["7", "30", "90", "custom"] as Choice[]).map((p) => (
                <option key={p} value={p}>
                  {PERIODS[p]}
                </option>
              ))}
            </Select>
          </Field>
          {choice === "custom" ? (
            <>
              <Field label="First day" htmlFor="report-from">
                <Input id="report-from" type="date" max={to || today} value={from} onChange={(e) => setFrom(e.target.value)} />
              </Field>
              <Field label="Last day" htmlFor="report-to">
                <Input id="report-to" type="date" min={from} max={today} value={to} onChange={(e) => setTo(e.target.value)} />
              </Field>
            </>
          ) : null}
          <Button
            variant="outline"
            disabled={!report?.incidents.length}
            onClick={() => report && download(`aegisflow-report-${report.from}-to-${report.to}.csv`, reportCsv(report))}
          >
            <Download aria-hidden />
            Download CSV
          </Button>
        </div>
      </div>
      {query.error ? (
        <Alert tone="danger" title="Couldn't load the report">
          {query.error}
        </Alert>
      ) : null}
      {report ? (
        <Content report={report} canChange={worksIncidents(me)} onChanged={() => void query.refresh()} />
      ) : query.error ? null : (
        <p role="status" className="py-10 text-center text-sm text-muted-foreground">
          {ready ? "Loading…" : "Choose the first day."}
        </p>
      )}
    </div>
  );
}
