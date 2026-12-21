"use client";

// "Alerts behind this incident": one line per alert or ticket that fed it,
// each opening to its full text, labels and links. An incident made straight
// through the API has none, so its own alert text shows instead.

import { ChevronRight, ExternalLink } from "lucide-react";

import { isTicketSource } from "@/components/intake-item";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { useAuth } from "@/lib/auth";
import { formatDateTime, formatTimeShort, humanize, sourceName } from "@/lib/format";
import type { AlertRecord, Incident } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

/** Labels with their own place (service, name, severity) aren't repeated as chips. */
const HIDDEN_LABELS = new Set(["service", "service_id", "alertname", "severity", "priority"]);

/** A word on how each one joined the incident (the first one opened it, so needs none). */
const JOINED: Partial<Record<AlertRecord["disposition"], string>> = {
  deduplicated: "repeat",
  grouped: "grouped",
  resolved: "recovered",
  suppressed: "during maintenance",
};

function origin(r: AlertRecord): string {
  const who = isTicketSource(r.source) ? `Ticket · filed by ${r.received_by}` : sourceName(r.source);
  const how = JOINED[r.disposition];
  return how ? `${who} · ${how}` : who;
}

function Line({ record: r }: { record: AlertRecord }) {
  const ticket = isTicketSource(r.source);
  const labels = Object.entries(r.labels ?? {}).filter(
    ([k, v]) => !HIDDEN_LABELS.has(k.toLowerCase()) && (typeof v === "string" || typeof v === "number") && v !== "",
  );
  const severity = r.source_severity
    ? ticket
      ? `Filer's estimate: ${humanize(r.source_severity)}`
      : `Tool's severity: ${r.source_severity}`
    : null;
  return (
    <li data-kind={ticket ? "ticket" : "alert"}>
      <details className="group">
        <summary className="flex cursor-pointer list-none items-start justify-between gap-4 py-3 [&::-webkit-details-marker]:hidden">
          <span className="flex min-w-0 items-start gap-2">
            <ChevronRight
              className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
              aria-hidden
            />
            <span className="min-w-0">
              <span className="block font-semibold break-words">
                {r.title}
                <span className="font-normal text-muted-foreground"> · {r.service_id}</span>
              </span>
              <span className="block font-mono text-xs text-muted-foreground">
                {origin(r)}
              </span>
            </span>
          </span>
          <span
            className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums"
            title={formatDateTime(r.received_at, { seconds: true })}
          >
            {formatTimeShort(r.received_at)}
          </span>
        </summary>
        <div className="mb-3 ml-6 space-y-2 rounded-lg bg-muted/60 p-3 text-sm">
          {r.description ? (
            <pre className="font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">{r.description}</pre>
          ) : (
            <p className="text-xs text-muted-foreground">No description was sent.</p>
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>{ticket ? `Filed by ${r.received_by}` : `Sent by ${sourceName(r.source)}`}</span>
            <span>{formatDateTime(r.received_at, { seconds: true })}</span>
            {severity ? <span>{severity}</span> : null}
            {labels.map(([k, v]) => (
              <span key={k} className="rounded bg-card px-1.5 py-px font-mono text-[11px] ring-1 ring-border">
                {k}={String(v)}
              </span>
            ))}
            {r.url && /^https?:\/\//.test(r.url) ? (
              <a
                href={r.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-0.5 underline hover:text-foreground"
              >
                {/runbook/i.test(r.url) ? "Runbook" : r.source === "manual" ? "Linked page" : "Open in tool"}
                <ExternalLink className="size-3" aria-hidden />
              </a>
            ) : null}
          </div>
        </div>
      </details>
    </li>
  );
}

export function IncidentAlertsCard({ incident }: { incident: Incident }) {
  const { api } = useAuth();
  const { data, error } = useQuery(`intake-of:${incident.id}:${incident.updated_at}`, () =>
    api.listIncidentIntake(incident.id),
  );
  const tickets = data?.filter((r) => isTicketSource(r.source)).length ?? 0;
  const noun = !data || tickets === 0 ? "Alerts" : tickets === data.length ? "Tickets" : "Alerts and tickets";
  return (
    <Card>
      <CardHeader
        title={`${noun} behind this incident${data ? ` (${data.length})` : ""}`}
        description={data?.length ? "Open a line for its full text, labels and links" : undefined}
      />
      <CardBody className="pt-2">
        {error ? (
          <p className="text-sm text-destructive">Couldn&apos;t load the alerts and tickets: {error}</p>
        ) : !data ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : data.length ? (
          <ul className="divide-y" aria-label="What came in">
            {data.map((r) => (
              <Line key={r.id} record={r} />
            ))}
          </ul>
        ) : (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">Made directly through the API. What it said:</p>
            <pre className="rounded-lg bg-muted/60 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
              {incident.alert}
            </pre>
          </div>
        )}
      </CardBody>
    </Card>
  );
}
