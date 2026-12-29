// Plain-language labels and formatting for the dashboard (NFR usability).

import { getPreferences } from "@/lib/preferences";
import type { AnalysisStatus, AuditEvent, Disposition, Incident, IncidentStatus, UpdateState, Verdict } from "./types";

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

export const STATUS_LABELS: Record<IncidentStatus, string> = {
  open: "Open",
  acknowledged: "Acknowledged",
  mitigating: "Mitigating",
  // Stored as "resolved": the fix is in and the incident is being reviewed before it's closed.
  resolved: "Review",
  closed: "Closed",
};

/**
 * Allowed status changes (must match ALLOWED_TRANSITIONS in backend/models/incident.py):
 * open → mitigating → resolved → closed, and a resolved incident can be reopened.
 * "acknowledged" is legacy (merged into mitigating); old rows can only move on.
 */
export const NEXT_STATUSES: Record<IncidentStatus, IncidentStatus[]> = {
  open: ["mitigating"],
  acknowledged: ["mitigating"],
  mitigating: ["resolved"],
  resolved: ["closed", "open"],
  closed: [],
};

/** The statuses people choose from (legacy "acknowledged" is left out). */
export const CURRENT_STATUSES: IncidentStatus[] = ["open", "mitigating", "resolved", "closed"];

export function canMoveTo(from: IncidentStatus, to: IncidentStatus): boolean {
  return (NEXT_STATUSES[from] ?? []).includes(to);
}

export function statusTone(status: IncidentStatus): Tone {
  switch (status) {
    case "open":
      return "danger";
    case "acknowledged":
    case "mitigating":
      return "info";
    case "resolved":
      return "warning"; // Review: waiting for someone to check and close it
    case "closed":
      return "success";
    default:
      return "neutral";
  }
}

export function severityTone(severity: string | null | undefined): Tone {
  switch ((severity || "").toLowerCase()) {
    case "critical":
      return "danger";
    case "high":
      return "warning";
    case "moderate":
    case "medium":
      return "info";
    default:
      return "neutral";
  }
}

/** Severity on Jev's 0-3 scale (Low 0 … Critical 3), as shown before its name. */
export function severityLevel(severity: string | null | undefined): number | null {
  const levels: Record<string, number> = { critical: 3, high: 2, moderate: 1, medium: 1, low: 0, minimal: 0 };
  const level = levels[(severity || "").toLowerCase()];
  return level === undefined ? null : level;
}

export const ANALYSIS_LABELS: Record<AnalysisStatus, string> = {
  none: "Not analysed",
  queued: "Waiting to analyse",
  running: "Analysing",
  completed: "Analysed",
  failed: "Analysis failed",
};

export function analysisInProgress(status: AnalysisStatus): boolean {
  return status === "queued" || status === "running";
}

const REVIEW_REASONS: Record<string, string> = {
  category_unknown: "The type of problem couldn't be identified",
  low_category_confidence: "Unsure what type of problem this is",
  low_severity_confidence: "Unsure how serious this is",
};

export function reviewReasonLabel(reason: string): string {
  return REVIEW_REASONS[reason] ?? humanize(reason);
}

/** "low_category_confidence" -> "Low category confidence" */
export function humanize(value: string): string {
  const text = value.replace(/[_.-]+/g, " ").trim();
  return text ? text[0].toUpperCase() + text.slice(1) : value;
}

// Short words that stay in capitals when an alert name is turned into a sentence.
const ACRONYMS = new Set([
  "api", "cpu", "db", "dns", "gc", "http", "https", "io", "ip", "jvm", "k8s", "lb",
  "oom", "os", "rds", "sla", "slo", "sql", "ssl", "tcp", "tls", "ui", "url", "vm",
]);

/**
 * Monitoring tools name alerts in different styles: "InventoryDiskFull"
 * (Prometheus), "orders-queue-backlog" (CloudWatch), "payment_db_down".
 * Turn identifier-style names into a plain sentence so every incident reads
 * the same way: "Inventory disk full", "Orders queue backlog". Names that
 * are already written as text (they contain spaces) only get a capital first
 * letter, so a person's own wording is kept.
 */
export function alertNameToSentence(name: string): string {
  const text = name.trim();
  if (!text) return text;
  if (/\s/.test(text)) return text[0].toUpperCase() + text.slice(1);

  const words = text
    .replace(/[_\-.:/]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2") // diskFull -> disk Full
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2") // DBConnection -> DB Connection
    .split(/\s+/)
    .filter(Boolean);

  return words
    .map((word, i) => {
      const lower = word.toLowerCase();
      if (ACRONYMS.has(lower)) return lower === "k8s" ? "K8s" : lower.toUpperCase();
      if (word.length > 1 && word === word.toUpperCase() && /[A-Z]/.test(word)) return word; // other acronyms: DB, AWS
      if (/\d/.test(word)) return lower; // p99, 5xx, 2s
      return i === 0 ? lower[0].toUpperCase() + lower.slice(1) : lower;
    })
    .join(" ");
}

/** The incident's name: the alert's first line, without the "[source]" prefix, as a sentence. */
/** "INC-418", or a short form of the id before incidents had numbers. */
export function incidentRef(incident: { id: string; number?: number | null }): string {
  return incident.number ? `INC-${incident.number}` : `#${incident.id.slice(0, 8)}`;
}

/** "14:08" today, "18 Dec 14:08" otherwise, in your own time zone. */
export function formatTimeShort(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = zonedParts(d);
  const today = zonedParts(now);
  const time = clockText(p.hour, p.minute);
  if (p.year === today.year && p.month === today.month && p.day === today.day) return time;
  return `${p.day} ${monthName(p.month)} ${time}`;
}

/** "4m ago", "2h ago", "3d ago". */
export function agoText(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "";
  const minutes = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/** The viewer's time zone abbreviation, e.g. "GMT+8" or "PST". */
export function zoneAbbreviation(at: Date = new Date(), timeZone: string | null = getPreferences().timeZone): string {
  const part = new Intl.DateTimeFormat(undefined, { timeZoneName: "short", ...(timeZone ? { timeZone } : {}) })
    .formatToParts(at)
    .find((p) => p.type === "timeZoneName");
  return part?.value ?? "";
}

export function incidentTitle(incident: Pick<Incident, "alert" | "service_id">): string {
  const first = (incident.alert || "").split("\n").find((line) => line.trim()) ?? "";
  const title = alertNameToSentence(first.replace(/^\[[^\]]+\]\s*/, ""));
  return title || `Alert on ${incident.service_id}`;
}

export function percent(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "n/a";
  return `${Math.round(value * 100)}%`;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

interface ZonedParts {
  year: number;
  /** 0-11 */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 (Sunday) to 6 */
  weekday: number;
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** The calendar parts of ``d`` in ``timeZone`` (default: the viewer's, from Settings or the computer). */
export function zonedParts(d: Date, timeZone: string | null = getPreferences().timeZone): ZonedParts {
  if (!timeZone) {
    return {
      year: d.getFullYear(),
      month: d.getMonth(),
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      second: d.getSeconds(),
      weekday: d.getDay(),
    };
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "0";
  return {
    year: Number(get("year")),
    month: Number(get("month")) - 1,
    day: Number(get("day")),
    hour: Number(get("hour")) % 24,
    minute: Number(get("minute")),
    second: Number(get("second")),
    weekday: WEEKDAY_INDEX[get("weekday")] ?? 0,
  };
}

function monthName(month: number): string {
  return new Date(Date.UTC(2000, month, 1)).toLocaleString("en-GB", { month: "short", timeZone: "UTC" });
}

/** "16:18", or "4:18 pm" with the 12-hour clock chosen in Settings. */
export function clockText(hour: number, minute: number, second?: number): string {
  const rest = `${pad(minute)}${second === undefined ? "" : `:${pad(second)}`}`;
  if (getPreferences().clock === "12") return `${hour % 12 || 12}:${rest} ${hour < 12 ? "am" : "pm"}`;
  return `${pad(hour)}:${rest}`;
}

/** "25 Nov 2026, 16:18" in the viewer's time zone (24-hour unless the 12-hour clock is chosen). */
export function formatDateTime(iso: string | null | undefined, opts: { seconds?: boolean } = {}): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = zonedParts(d);
  return `${p.day} ${monthName(p.month)} ${p.year}, ${clockText(p.hour, p.minute, opts.seconds ? p.second : undefined)}`;
}

/** "25 Nov 2026" in the viewer's time zone. */
export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = zonedParts(d);
  return `${p.day} ${monthName(p.month)} ${p.year}`;
}

/** A datetime-local input value ("2026-11-25T14:30", local time) as an ISO time with timezone. */
export function localInputToIso(value: string): string | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** A Date as a datetime-local input value ("2026-11-25T14:30", local time). */
export function dateToLocalInput(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Is a maintenance window running now, or still to come? */
export function windowState(w: { starts_at: string; ends_at: string }, now: Date = new Date()): "active" | "upcoming" | "ended" {
  if (new Date(w.ends_at) <= now) return "ended";
  return new Date(w.starts_at) <= now ? "active" : "upcoming";
}

/** Makes "Inventory disk full", "InventoryDiskFull" and "inventory-disk-full" compare equal. */
export function searchKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function matchesSearch(
  incident: Pick<Incident, "alert" | "service_id"> & { number?: number | null },
  query: string,
): boolean {
  const q = searchKey(query);
  if (!q) return true;
  const firstLine = (incident.alert || "").split("\n")[0] ?? "";
  const ref = incident.number ? searchKey(`INC-${incident.number}`) : "";
  return (
    searchKey(incidentTitle(incident)).includes(q) ||
    searchKey(firstLine).includes(q) ||
    searchKey(incident.service_id || "").includes(q) ||
    (!!ref && (ref === q || ref.includes(q)))
  );
}

export function timeAgo(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const seconds = Math.round((now.getTime() - then) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} d ago`;
}

/** What happened to a submitted alert or ticket, in one sentence. */
export function dispositionMessage(disposition: Disposition, serviceId: string, noun: "alert" | "ticket" = "alert"): string {
  const This = noun === "ticket" ? "This ticket" : "This alert";
  const the = `the ${noun}`;
  switch (disposition) {
    case "created":
      return "A new incident was opened and the analysis has started.";
    case "deduplicated":
      return `${This} repeats one that already has an open incident, so it was added to that incident.`;
    case "grouped":
      return `${This} is related to a recent incident, so it was added to that incident.`;
    case "suppressed":
      return `${serviceId} is in a maintenance window, so ${the} was recorded but no incident was opened.`;
    case "resolved":
      return `The ${noun} was marked as recovered and noted on the incident.`;
    case "ignored":
      return `The ${noun} was recorded for information only. No incident was opened.`;
    default:
      return `The ${noun} was stored and will be processed shortly.`;
  }
}

/** Monitoring tools that send alerts, by their source id. */
export const SOURCE_NAMES: Record<string, string> = {
  alertmanager: "Alertmanager",
  grafana: "Grafana",
  datadog: "Datadog",
  cloudwatch: "CloudWatch",
};

export function sourceName(source: string): string {
  return SOURCE_NAMES[source] ?? humanize(source);
}

/** What an alert or ticket led to, for the Alerts & tickets table. */
export const INTAKE_OUTCOMES: Record<Disposition, string> = {
  received: "Being processed",
  created: "Opened an incident",
  deduplicated: "Added to an open incident (repeat)",
  grouped: "Added to a related incident",
  suppressed: "Recorded during maintenance",
  resolved: "Marked recovered",
  ignored: "Recorded only",
};

/** A responder's verdict on the AI's cause (FR-28). */
export const VERDICT_LABELS: Record<Verdict, string> = { right: "Right", partly: "Partly right", wrong: "Wrong" };

export const VERDICT_TONES: Record<Verdict, Tone> = { right: "success", partly: "warning", wrong: "danger" };

/** "19 min", "3 h 5 min" or "2 d 4 h". */
export function durationText(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const [big, small, bigUnit, smallUnit] =
    minutes < 1440
      ? [Math.floor(minutes / 60), minutes % 60, "h", "min"]
      : [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60), "d", "h"];
  return small ? `${big} ${bigUnit} ${small} ${smallUnit}` : `${big} ${bigUnit}`;
}

/** A length in seconds: "45 sec", "19 min", "3 h 5 min"; a dash when there is none. */
export function secondsText(seconds: number | null): string {
  if (seconds === null) return "–";
  return seconds < 60 ? `${Math.round(seconds)} sec` : durationText(Math.round(seconds / 60));
}

/** Where things stand, in a status update. */
export const UPDATE_STATES: Record<UpdateState, string> = {
  investigating: "Looking into it",
  fixing: "Fixing it",
  watching: "Fix in, checking it",
  resolved: "Resolved",
};

const EVENT_LABELS: Record<string, string> = {
  "incident.created": "Incident opened",
  "incident.status_changed": "Status changed",
  "analysis.queued": "Analysis queued",
  "analysis.started": "Analysis started",
  "alert.sanitized": "Sensitive values removed from the alert",
  "graph.enriched": "Service map checked",
  "triage.completed": "Quick triage finished",
  "ai.invoked": "AI analysis run",
  "ai.skipped": "AI analysis skipped (low risk)",
  "ai.fallback": "Backup analysis used",
  "evidence.gathered": "Evidence gathered",
  "evidence.failed": "Evidence couldn't be gathered",
  "knowledge.found": "Runbooks and past incidents checked",
  "knowledge.failed": "Runbooks and past incidents couldn't be checked",
  "runbook.checked": "Runbook checks run",
  "incident.resolution_recorded": "Cause and fix recorded",
  "analysis.feedback_given": "AI analysis rated",
  "analysis.saved": "Analysis saved",
  "analysis.failed": "Analysis failed",
  "alert.received": "Alert received",
  "alert.deduplicated": "Repeat alert received",
  "alert.suppressed": "Alert suppressed (maintenance)",
  "alert.resolved_at_source": "Monitoring tool reported recovery",
  "alert.grouped": "Related alert grouped in",
  "triage.review_requested": "Sent for human review",
  "triage.reviewed": "Reviewed by a person",
  "triage.corrected": "Triage corrected by a person",
  "action.tested": "Action tested, nothing changed",
  "action.requested": "Action asked for",
  "action.confirmed": "Action confirmed",
  "action.approved": "Action approved",
  "action.rejected": "Action rejected",
  "action.cancelled": "Action cancelled",
  "action.expired": "Action ran out of time",
  "action.finished": "Action finished",
  "action.checked": "Checked whether the action worked",
  "update.published": "Status update posted",
  "incident.left_out_of_reports": "Left out of the reports",
  "incident.counted_in_reports": "Counted in the reports again",
  "postmortem.drafted": "Postmortem drafted",
  "postmortem.saved": "Postmortem draft changed",
  "postmortem.published": "Postmortem published",
  "postmortem.corrected": "Published postmortem corrected",
  "action_item.added": "Action item added",
  "action_item.updated": "Action item changed",
  "action_item.removed": "Action item removed",
  "incident.assigned": "Assignee changed",
  "incident.paged": "On-call paged",
  "incident.page_skipped": "Escalation step skipped",
  "incident.paging_stopped": "Paging stopped",
  "incident.paging_exhausted": "Paging ended",
};

export function eventLabel(eventType: string): string {
  return EVENT_LABELS[eventType] ?? humanize(eventType);
}

/** A short extra detail for some timeline events. */
/** "2 yes, 1 unknown" */
function checkCounts(counts: unknown): string | null {
  const said = (counts ?? {}) as Record<string, unknown>;
  return ["yes", "no", "unknown"].flatMap((a) => (said[a] ? [`${String(said[a])} ${a}`] : [])).join(", ") || null;
}

export function eventDetail(event: Pick<AuditEvent, "event_type" | "payload">): string | null {
  const p = event.payload || {};
  const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : null);
  switch (event.event_type) {
    case "incident.status_changed": {
      const from = str(p.from) ?? str(p.old_status);
      const to = str(p.to) ?? str(p.new_status);
      const label = (s: string) => STATUS_LABELS[s as IncidentStatus] ?? humanize(s);
      return from && to ? `${label(from)} → ${label(to)}` : null;
    }
    case "triage.completed": {
      const category = str(p.category) ?? str(p.incident_category);
      const severity = str(p.severity) ?? str(p.severity_score);
      const parts = [category && humanize(category), severity && `severity ${severity}`].filter(Boolean);
      return parts.length ? parts.join(", ") : null;
    }
    case "alert.grouped": {
      const service = str(p.service_id);
      const via = p.shared_component && typeof p.shared_component === "object"
        ? str((p.shared_component as Record<string, unknown>).id)
        : str(p.shared_component);
      if (service && via) return `${service}, via ${via}`;
      return service;
    }
    case "incident.assigned": {
      const to = str(p.to);
      return to ? `Now: ${to}` : "Unassigned";
    }
    case "triage.corrected": {
      const obj = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
      const from = obj(p.from);
      const to = obj(p.to);
      const parts: string[] = [];
      if (str(from.category) !== str(to.category) && str(to.category)) {
        parts.push(`${from.category ? humanize(String(from.category)) : "Pending"} → ${humanize(String(to.category))}`);
      }
      if (str(from.severity) !== str(to.severity) && str(to.severity)) {
        parts.push(`${str(from.severity) ?? "Pending"} → ${str(to.severity)}`);
      }
      const note = str(p.note);
      return [parts.join(", "), note && `"${note}"`].filter(Boolean).join(" · ") || null;
    }
    case "analysis.queued":
      return p.force_ai === true ? "A person asked for the AI analysis" : null;
    case "ai.invoked":
    case "analysis.saved":
      return str(p.model_name) ?? str(p.model);
    case "analysis.failed":
      return str(p.error);
    case "incident.paged": {
      const people = Array.isArray(p.people) ? p.people.map(String).join(", ") : null;
      const step = str(p.step) && str(p.steps) ? `step ${p.step} of ${p.steps}` : null;
      const again = typeof p.round === "number" && p.round > 0 ? `reminder ${p.round}` : null;
      const count = (n: unknown, one: string, many: string) =>
        typeof n === "number" && n > 0 ? `${n} ${n === 1 ? one : many}` : null;
      const sent = [count(p.emailed, "email", "emails"), count(p.slacked, "Slack message", "Slack messages")].filter(Boolean).join(", ");
      return [people && `${people} (${str(p.target)})`, step, again, sent ? `sent ${sent}` : null]
        .filter(Boolean).join(" · ") || null;
    }
    case "incident.page_skipped": {
      const next = str(p.next_target) && str(p.next_at) ? `${p.next_target} next, at ${formatDateTime(String(p.next_at))}` : null;
      return [str(p.reason), next].filter(Boolean).join(" · ") || null;
    }
    case "evidence.gathered": {
      const count = (n: unknown, one: string, many: string) =>
        typeof n === "number" && n > 0 ? `${n} ${n === 1 ? one : many}` : null;
      const found = [count(p.deploys, "deploy", "deploys"), count(p.metrics, "metric", "metrics"),
        count(p.logs, "log line", "log lines")].filter(Boolean).join(", ");
      return found || (p.scope === "deploys" ? "No recent deploys" : "Nothing found");
    }
    case "knowledge.found": {
      const refs = [p.runbooks, p.past_incidents].flatMap((l) => (Array.isArray(l) ? l.map(String) : []));
      const checks = checkCounts(p.checks);
      return refs.length ? `Given to the AI: ${refs.join(", ")}${checks ? ` · Checks: ${checks}` : ""}` : "None fit";
    }
    case "runbook.checked":
      return checkCounts(p);
    case "action.tested":
    case "action.requested":
    case "action.confirmed":
    case "action.approved":
    case "action.rejected":
    case "action.cancelled":
    case "action.expired":
    case "action.finished": {
      const what = `${p.action === "rollback" ? "Roll back" : "Restart"} ${str(p.service_id) ?? "the service"}`;
      const versions = p.action === "rollback" && str(p.to_version)
        ? ` ${str(p.from_version) ? `from ${p.from_version} ` : ""}to ${p.to_version}`
        : "";
      const outcome = event.event_type === "action.finished"
        ? { succeeded: "Done", failed: "Failed" }[String(p.outcome)] ?? "No clear result: check the service"
        : event.event_type === "action.tested" && p.ok === false && !p.nothing_to_do ? "Didn't pass" : null;
      return [what + versions, outcome, str(p.message), str(p.reason), str(p.via) && `from ${p.via}`]
        .filter(Boolean).join(" · ");
    }
    case "action.checked": {
      const outcome = { cleared: "The problem no longer shows", still_there: "The problem still shows" }[String(p.outcome)]
        ?? "Not clear yet";
      return [outcome, ...(Array.isArray(p.checks) ? p.checks.map(String) : [])].join(" · ");
    }
    case "incident.resolution_recorded":
      return `Cause: ${str(p.root_cause) ?? "?"} · Fix: ${str(p.fix) ?? "?"}`;
    case "analysis.feedback_given": {
      const comment = str(p.comment);
      return [VERDICT_LABELS[str(p.verdict) as Verdict], comment && `"${comment}"`].filter(Boolean).join(" · ") || null;
    }
    case "update.published":
      return [UPDATE_STATES[str(p.state) as UpdateState], str(p.body)].filter(Boolean).join(": ");
    case "postmortem.drafted":
      return p.model ? "By the AI" : "From the timeline, without the AI";
    case "action_item.added":
    case "action_item.removed":
      return [str(p.title), str(p.owner), str(p.due_on) && `due ${p.due_on}`].filter(Boolean).join(" · ");
    case "action_item.updated": {
      const c = (p.changes ?? {}) as Record<string, unknown>;
      const said = [
        c.status && `now ${String(c.status).replace("_", " ")}`,
        c.owner && `owner ${c.owner}`,
        c.due_on && `due ${c.due_on}`,
      ].filter(Boolean);
      return [str(p.title), ...said].filter(Boolean).join(" · ");
    }
    case "incident.paging_stopped":
      return str(p.reason);
    case "incident.paging_exhausted":
      return str(p.reason) ?? "Nobody picked it up; every step of the escalation policy was tried";
    default:
      return null;
  }
}
