// What came in: one alert from a monitoring tool or one ticket a person filed,
// and how to tell them apart at a glance.

import { Bell, ExternalLink, Server, UserRound } from "lucide-react";

import { INTAKE_OUTCOMES, formatDateTime, humanize, sourceName } from "@/lib/format";
import type { AlertRecord, Incident } from "@/lib/types";

/** Labels with their own place (service, name, severity) aren't repeated as chips. */
const HIDDEN_LABELS = new Set(["service", "service_id", "alertname", "severity", "priority"]);

const BADGE =
  "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset";
const TICKET_TONE =
  "bg-violet-50 text-violet-800 ring-violet-200 dark:bg-violet-950/60 dark:text-violet-200 dark:ring-violet-800";
const ALERT_TONE =
  "bg-blue-50 text-blue-900 ring-blue-200 dark:bg-blue-950/60 dark:text-blue-100 dark:ring-blue-800";

export const isTicketSource = (source: string | null | undefined) => source === "manual";

/**
 * "Ticket" (a person filed it), "Alert · <tool>" (a monitoring tool sent it),
 * or "API" (made directly through the API, with no alert behind it).
 */
export function TypeBadge({ source, detail }: { source: string | null | undefined; detail?: string | null }) {
  if (isTicketSource(source)) {
    return (
      <span className={`${BADGE} ${TICKET_TONE}`}>
        <UserRound className="size-3" aria-hidden />
        Ticket{detail ? ` · ${detail}` : ""}
      </span>
    );
  }
  if (!source) {
    return (
      <span className={`${BADGE} bg-muted text-muted-foreground ring-border`}>
        <Server className="size-3" aria-hidden />
        API
      </span>
    );
  }
  return (
    <span className={`${BADGE} ${ALERT_TONE}`}>
      <Bell className="size-3" aria-hidden />
      Alert · {detail ?? sourceName(source)}
    </span>
  );
}

/** The tab an incident belongs to, from what opened it. */
export function incidentKind(incident: Pick<Incident, "source">): "ticket" | "alert" {
  return isTicketSource(incident.source) ? "ticket" : "alert";
}

/** "3 alerts · 1 ticket" */
export function intakeSummary(counts: { alerts: number; tickets: number }): string {
  const parts = [];
  if (counts.alerts) parts.push(`${counts.alerts} alert${counts.alerts === 1 ? "" : "s"}`);
  if (counts.tickets) parts.push(`${counts.tickets} ticket${counts.tickets === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

/** Who raised it: the person who filed a ticket, or the tool (and its API key) that sent an alert. */
function raisedBy(r: AlertRecord): string {
  if (isTicketSource(r.source)) return `Filed by ${r.received_by}`;
  const key = r.received_by.startsWith("apikey:") ? ` (key ${r.received_by.slice(7)})` : "";
  return `Sent by ${sourceName(r.source)}${key}`;
}

/** One alert or ticket behind an incident, as a line in its expanded row. */
export function IntakeItem({ record: r }: { record: AlertRecord }) {
  const ticket = isTicketSource(r.source);
  const chips = ticket
    ? []
    : Object.entries(r.labels ?? {})
        .filter(([k, v]) => !HIDDEN_LABELS.has(k.toLowerCase()) && typeof v === "string" && v)
        .slice(0, 4);
  const severity = r.source_severity
    ? ticket
      ? `Filer's estimate: ${humanize(r.source_severity)}`
      : `Tool's severity: ${r.source_severity}`
    : ticket
      ? "Severity left to AegisFlow"
      : null;
  return (
    <li
      data-kind={ticket ? "ticket" : "alert"}
      className={`space-y-1 border-l-4 py-2 pl-3 ${ticket ? "border-l-violet-400" : "border-l-slate-300 dark:border-l-slate-600"}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <TypeBadge source={r.source} />
        <span className={ticket ? "font-medium" : "font-mono text-[13px] font-medium"}>{r.title}</span>
        <span className="text-xs text-muted-foreground">
          {INTAKE_OUTCOMES[r.disposition] ?? humanize(r.disposition)}
        </span>
      </div>
      {r.description ? (
        <p className={`text-xs text-muted-foreground ${ticket ? "line-clamp-3" : "line-clamp-1"}`}>{r.description}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>
          {raisedBy(r)} · {formatDateTime(r.received_at)}
        </span>
        {severity ? <span>{severity}</span> : null}
        {chips.map(([k, v]) => (
          <span key={k} className="rounded bg-muted px-1.5 py-px font-mono text-[11px]">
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
            {/runbook/i.test(r.url) ? "Runbook" : "Open in tool"}
            <ExternalLink className="size-3" aria-hidden />
          </a>
        ) : null}
      </div>
    </li>
  );
}
