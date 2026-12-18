"use client";

// Alerts & tickets: every piece of work, one row per incident, marked by what
// opened it (an alert from a monitoring tool, a ticket a person filed, or the
// API). Each row expands to show the alerts and tickets behind it.

import { cn } from "cn";
import { ChevronDown, ChevronRight, RefreshCw, Search, Siren, SlidersHorizontal, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Fragment, Suspense, useMemo, useState } from "react";

import { shortName } from "@/components/assignee-control";
import { ReviewBadge, SeverityBadge, StatusBadge } from "@/components/incident-badges";
import { MyOncallCard } from "@/components/oncall";
import { IntakeItem, TypeBadge, intakeSummary, isTicketSource } from "@/components/intake-item";
import { Button, buttonVariants } from "@/components/ui/button";
import { Alert, Input, Select } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import {
  CURRENT_STATUSES,
  STATUS_LABELS,
  formatDateTime,
  formatTimeShort,
  humanize,
  incidentRef,
  incidentTitle,
  localInputToIso,
  matchesSearch,
  zoneAbbreviation,
} from "@/lib/format";
import type { Incident, IncidentOrigin, IncidentStatus, Person } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

const LIMIT = 200;

const SEVERITIES = [
  { value: "Critical", label: "Critical" },
  { value: "High", label: "High" },
  { value: "Moderate", label: "Moderate" },
  { value: "Low", label: "Low" },
  { value: "pending", label: "Not rated yet" },
];

interface Filters {
  search: string;
  status: IncidentStatus | "";
  service: string;
  severity: string;
  from: string; // datetime-local value
  to: string;
}

const NO_FILTERS: Filters = { search: "", status: "", service: "", severity: "", from: "", to: "" };

export default function AlertsAndTicketsPage() {
  return (
    <Suspense fallback={<p className="py-10 text-center text-sm text-muted-foreground">Loading…</p>}>
      <AlertsAndTickets />
    </Suspense>
  );
}

function AlertsAndTickets() {
  const { api } = useAuth();
  const me = useMe();
  const router = useRouter();
  const pathname = usePathname() || "/alerts";
  const params = useSearchParams();
  const type = params.get("type");
  const origin: IncidentOrigin | undefined = type === "alert" || type === "ticket" ? type : undefined;
  // Shortcuts from "Your on-call" and the summary cards: ?assigned=me|none, ?review=1, ?status=open.
  const assigned = params.get("assigned");
  const reviewOnly = params.get("review") === "1";
  const statusParam = params.get("status");
  const shortcut = [
    assigned === "me" ? "assigned to me" : assigned === "none" ? "unassigned" : null,
    reviewOnly ? "waiting for review" : null,
    statusParam ? `status ${STATUS_LABELS[statusParam as IncidentStatus] ?? statusParam}` : null,
  ].filter(Boolean);

  const canEdit = hasRole(me, "responder");
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const set = <K extends keyof Filters>(key: K, value: Filters[K]) => setFilters((f) => ({ ...f, [key]: value }));
  const [moreFilters, setMoreFilters] = useState(false);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // Everything except the name search is filtered by the backend.
  const query = {
    origin,
    status: filters.status || (statusParam as IncidentStatus | null) || undefined,
    assigned_to: assigned === "me" ? me.user_id : assigned === "none" ? "none" : undefined,
    needs_review: reviewOnly ? true : undefined,
    service_id: filters.service || undefined,
    severity: filters.severity || undefined,
    opened_from: localInputToIso(filters.from),
    opened_to: localInputToIso(filters.to),
    with_intake: true,
    limit: LIMIT,
  };
  const { data, error, loading, refresh } = useQuery(
    `incidents:${JSON.stringify(query)}`,
    () => api.listIncidents(query),
    { intervalMs: 15_000 },
  );
  const counts = useQuery("incident-origins", () => api.incidentOrigins(), { intervalMs: 15_000 });
  const summary = useQuery("incident-summary", () => api.summary(), { intervalMs: 15_000 });
  const services = useQuery("services", () => api.listServices());
  const people = useQuery("people", () => api.listPeople(), { enabled: canEdit });
  const triage = useQuery("question-sets", () => api.listQuestionSets());

  const rows = useMemo(() => (data ?? []).filter((i) => matchesSearch(i, filters.search)), [data, filters.search]);
  const serviceOptions = useMemo(() => {
    const ids = new Set<string>((services.data ?? []).filter((s) => !s.retired_at).map((s) => s.id));
    for (const i of data ?? []) ids.add(i.service_id);
    if (filters.service) ids.add(filters.service);
    return [...ids].sort();
  }, [services.data, data, filters.service]);

  const filtered = JSON.stringify(filters) !== JSON.stringify(NO_FILTERS);
  const hiddenFilters = !!(filters.service || filters.from || filters.to);
  const badRange = !!filters.from && !!filters.to && filters.from > filters.to;
  const refreshAll = () => {
    void refresh();
    void counts.refresh();
    void summary.refresh();
  };

  const c = counts.data;
  const tabs: { origin: IncidentOrigin | undefined; label: string; count: number | undefined }[] = [
    { origin: undefined, label: "All", count: c ? c.alert + c.ticket : undefined },
    { origin: "alert", label: "Alerts", count: c?.alert },
    { origin: "ticket", label: "Tickets", count: c?.ticket },
  ];
  const total = c ? (origin ? c[origin] : c.alert + c.ticket) : undefined;
  const noun = origin === "alert" ? "alert" : origin === "ticket" ? "ticket" : "item";
  const go = (next: Record<string, string | null>) => {
    const q = new URLSearchParams();
    if (origin) q.set("type", origin);
    for (const [k, v] of Object.entries(next)) if (v) q.set(k, v);
    const text = q.toString();
    router.replace(text ? `${pathname}?${text}` : pathname);
  };
  const sm = summary.data;
  const zone = zoneAbbreviation();
  const cards: {
    key: string;
    label: string;
    value: number | undefined;
    note: string;
    tone: string;
    active: boolean;
    target: Record<string, string | null>;
  }[] = [
    {
      key: "open",
      label: "Open",
      value: sm?.open,
      note: sm?.paging_critical ? `${sm.paging_critical} Critical paging now` : "Nobody working on them yet",
      tone: "text-red-600 dark:text-red-400",
      active: statusParam === "open" && !reviewOnly,
      target: { status: "open" },
    },
    {
      key: "mitigating",
      label: "Mitigating",
      value: sm?.mitigating,
      note: "Assigned to responders",
      tone: "text-foreground",
      active: statusParam === "mitigating",
      target: { status: "mitigating" },
    },
    {
      key: "review",
      label: "Review",
      value: sm?.resolved,
      note: "Fix in, awaiting close",
      tone: "text-foreground",
      active: statusParam === "resolved",
      target: { status: "resolved" },
    },
    {
      key: "needs-review",
      label: "Needs triage review",
      value: sm?.needs_review,
      note: "Triage unsure: a person should check",
      tone: "text-amber-600 dark:text-amber-400",
      active: reviewOnly && !statusParam,
      target: { review: "1" },
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Alerts &amp; tickets</h1>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            One row per incident, from your monitoring tools (Prometheus, Grafana, Datadog, CloudWatch) and tickets
            people file by hand. Repeats and related alerts join a row instead of adding one.
          </p>
        </div>
        <div className="flex flex-col items-end gap-2">
          {canEdit ? (
            <Link href="/tickets/new" className={buttonVariants({ size: "lg", className: "rounded-lg px-3.5" })}>
              <Siren aria-hidden />
              File a ticket
            </Link>
          ) : null}
          <p className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
            <RefreshCw className="size-3.5" aria-hidden />
            Auto-refresh 15s
            {triage.data ? ` · Triage v${triage.data.active_version} active` : ""}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4" aria-label="Summary">
        {cards.map((card) => (
          <button
            key={card.key}
            type="button"
            aria-pressed={card.active}
            onClick={() => go(card.active ? {} : card.target)}
            className={cn(
              "rounded-xl border bg-card p-5 text-left shadow-xs transition-colors hover:border-ring/60",
              card.active && "border-primary ring-1 ring-primary",
            )}
          >
            <span className="block text-sm font-medium">{card.label}</span>
            <span className={cn("mt-2 block text-2xl font-bold tabular-nums", card.tone)}>
              {card.value ?? "–"}
            </span>
            <span className="mt-1 block text-sm text-muted-foreground">{card.note}</span>
          </button>
        ))}
      </div>

      <MyOncallCard />

      {shortcut.length ? (
        <p className="flex items-center gap-2 text-sm">
          Showing only: <span className="font-medium">{shortcut.join(", ")}</span>
          <Link href={origin ? `${pathname}?type=${origin}` : pathname} className="underline underline-offset-4">
            Show all
          </Link>
        </p>
      ) : null}

      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div role="tablist" aria-label="Show" className="inline-flex gap-1 rounded-lg bg-muted p-1">
            {tabs.map((t) => {
              const active = t.origin === origin;
              return (
                <button
                  key={t.label}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => router.replace(t.origin ? `${pathname}?type=${t.origin}` : pathname)}
                  className={cn(
                    "rounded-md px-3 py-1 text-sm font-medium transition-colors",
                    active ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t.label}
                  {t.count !== undefined ? <span className="tabular-nums"> ({t.count})</span> : null}
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden
              />
              <Input
                type="search"
                aria-label="Search by name"
                placeholder="Search name, service or INC…"
                value={filters.search}
                onChange={(e) => set("search", e.target.value)}
                className="w-64 pl-9"
              />
            </div>
            <Select
              aria-label="Filter by severity"
              value={filters.severity}
              onChange={(e) => set("severity", e.target.value)}
              className="w-auto"
            >
              <option value="">All severities</option>
              {SEVERITIES.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </Select>
            <Select
              aria-label="Filter by status"
              value={filters.status}
              onChange={(e) => set("status", e.target.value as IncidentStatus | "")}
              className="w-auto"
            >
              <option value="">All statuses</option>
              {CURRENT_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABELS[s]}
                </option>
              ))}
            </Select>
            <Button
              variant="outline"
              size="lg"
              aria-expanded={moreFilters || hiddenFilters}
              onClick={() => setMoreFilters((v) => !v)}
            >
              <SlidersHorizontal aria-hidden />
              More filters
              {hiddenFilters ? <span className="size-1.5 rounded-full bg-primary" aria-label="(in use)" /> : null}
            </Button>
          </div>
        </div>

        {moreFilters || hiddenFilters ? (
          <div className="grid grid-cols-1 gap-3 rounded-xl border bg-card p-4 shadow-xs sm:grid-cols-3">
            <FilterField label="Service">
              <Select
                aria-label="Filter by service"
                value={filters.service}
                onChange={(e) => set("service", e.target.value)}
              >
                <option value="">All</option>
                {serviceOptions.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </Select>
            </FilterField>
            <FilterField label="Opened from">
              <Input
                type="datetime-local"
                aria-label="Opened from"
                value={filters.from}
                max={filters.to || undefined}
                onChange={(e) => set("from", e.target.value)}
              />
            </FilterField>
            <FilterField label="Opened to">
              <Input
                type="datetime-local"
                aria-label="Opened to"
                value={filters.to}
                min={filters.from || undefined}
                onChange={(e) => set("to", e.target.value)}
              />
            </FilterField>
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-3 text-sm">
          <span className="text-muted-foreground" aria-live="polite">
            {loading
              ? "Loading…"
              : `${rows.length} ${noun}${rows.length === 1 ? "" : "s"}` +
                (total !== undefined && total > LIMIT && !filtered ? ` (the latest ${LIMIT} of ${total})` : "")}
          </span>
          <div className="flex items-center gap-4">
            {filtered ? (
              <button
                type="button"
                onClick={() => setFilters(NO_FILTERS)}
                className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" aria-hidden />
                Clear filters
              </button>
            ) : null}
            <button
              type="button"
              onClick={refreshAll}
              className="inline-flex items-center gap-1.5 text-muted-foreground hover:text-foreground"
            >
              <RefreshCw className="size-3.5" aria-hidden />
              Refresh
            </button>
          </div>
        </div>
      </div>

      {badRange ? (
        <Alert tone="warning">&quot;Opened from&quot; is after &quot;Opened to&quot;, so nothing can match.</Alert>
      ) : null}
      {error ? (
        <Alert tone="danger" title="Couldn't load alerts and tickets">
          {error}
        </Alert>
      ) : null}

      <div className="overflow-x-auto rounded-xl border bg-card shadow-xs">
        <table className="w-full text-sm">
          <thead className="border-b bg-muted/60 text-left text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            <tr>
              <th scope="col" className="px-4 py-3">
                Incident &amp; source
              </th>
              <th scope="col" className="hidden px-4 py-3 lg:table-cell">
                Service &amp; category
              </th>
              <th scope="col" className="px-4 py-3">
                Severity
              </th>
              <th scope="col" className="px-4 py-3">
                Status
              </th>
              <th scope="col" className="hidden px-4 py-3 md:table-cell">
                Assignee
              </th>
              <th scope="col" className="hidden px-4 py-3 whitespace-nowrap xl:table-cell">
                Opened{zone ? <span className="normal-case"> ({zone})</span> : null}
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                Action
              </th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-muted-foreground">
                  Loading…
                </td>
              </tr>
            ) : data && rows.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-muted-foreground">
                  {filtered ? `No ${noun}s match these filters.` : `No ${noun}s yet.`}
                </td>
              </tr>
            ) : (
              rows.map((incident) => (
                <Row
                  key={incident.id}
                  incident={incident}
                  people={people.data}
                  canEdit={canEdit}
                  expanded={open.has(incident.id)}
                  onToggle={() => toggle(incident.id)}
                  onOpen={(hash) => router.push(`/incidents/${incident.id}${hash ?? ""}`)}
                  onChanged={refreshAll}
                />
              ))
            )}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        Monitoring tools send alerts to <code className="font-mono">/alerts/webhooks/&lt;tool&gt;</code>.
      </p>
    </div>
  );
}

/** The name shown for the assignee: their name if we know it, else the start of their email. */
function assigneeName(incident: Incident, people: Person[] | undefined): string | null {
  if (!incident.assigned_to) return null;
  const person = people?.find((p) => p.user_id === incident.assigned_to);
  return person?.display_name || shortName(incident.assigned_to_email ?? person?.email);
}

/** The source badge's detail: "3 grouped", the tool's name, or nothing. */
function sourceDetail(incident: Incident): string | null {
  const alerts = incident.intake?.alerts ?? 0;
  if (!isTicketSource(incident.source) && alerts > 1) return `${alerts} grouped`;
  return null;
}

function Row({
  incident,
  people,
  canEdit,
  expanded,
  onToggle,
  onOpen,
  onChanged,
}: {
  incident: Incident;
  people: Person[] | undefined;
  canEdit: boolean;
  expanded: boolean;
  onToggle: () => void;
  onOpen: (hash?: string) => void;
  onChanged: () => void;
}) {
  const { api } = useAuth();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const intake = incident.intake ?? { alerts: 0, tickets: 0 };
  const fedBy = intakeSummary(intake);
  const assignee = assigneeName(incident, people);
  const paging = incident.paging ?? [];

  async function pickUp() {
    setBusy(true);
    setProblem(null);
    try {
      await api.changeStatus(incident.id, "mitigating");
      onChanged();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.detail : "Couldn't pick it up.");
    } finally {
      setBusy(false);
    }
  }

  const stop = (e: React.MouseEvent) => e.stopPropagation();
  let action: React.ReactNode;
  if (canEdit && incident.status === "open") {
    action = (
      <Button
        size="sm"
        disabled={busy}
        onClick={(e) => {
          stop(e);
          void pickUp();
        }}
        title="Move to Mitigating, assign it to you and stop paging"
      >
        {busy ? "Picking up…" : "Pick up"}
      </Button>
    );
  } else if (canEdit && incident.needs_review && incident.status !== "closed") {
    action = (
      <Button
        size="sm"
        variant="outline"
        onClick={(e) => {
          stop(e);
          onOpen("#triage");
        }}
      >
        Confirm triage
      </Button>
    );
  } else {
    action = (
      <Button
        size="sm"
        variant="outline"
        onClick={(e) => {
          stop(e);
          onOpen();
        }}
      >
        {incident.status === "closed" ? "View" : "Inspect"}
      </Button>
    );
  }

  return (
    <Fragment>
      <tr
        onClick={() => onOpen()}
        data-kind={isTicketSource(incident.source) ? "ticket" : "alert"}
        className={cn("cursor-pointer hover:bg-muted/40", expanded ? "" : "border-b last:border-0")}
      >
        <td
          className={cn(
            "px-4 py-3.5 align-top md:max-w-96",
            isTicketSource(incident.source) && "border-l-2 border-l-violet-400",
          )}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs font-semibold">{incidentRef(incident)}</span>
            {incident.needs_review ? <ReviewBadge /> : <TypeBadge source={incident.source} detail={sourceDetail(incident)} />}
          </div>
          <Link
            href={`/incidents/${incident.id}`}
            className="mt-1 block font-medium hover:underline"
            onClick={stop}
          >
            {incidentTitle(incident)}
          </Link>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            <span className="font-mono lg:hidden">{incident.service_id}</span>
            {incident.grouped_services.length ? <span>+{incident.grouped_services.length} related</span> : null}
            {fedBy ? (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={(e) => {
                  stop(e);
                  onToggle();
                }}
                className="inline-flex items-center gap-0.5 hover:text-foreground"
              >
                {expanded ? (
                  <ChevronDown className="size-3.5" aria-hidden />
                ) : (
                  <ChevronRight className="size-3.5" aria-hidden />
                )}
                {expanded ? "Hide" : "Show"} {fedBy}
              </button>
            ) : null}
          </div>
          {problem ? <p className="mt-1 text-xs text-destructive">{problem}</p> : null}
        </td>
        <td className="hidden px-4 py-3.5 align-top lg:table-cell">
          <div className="font-mono text-xs">{incident.service_id}</div>
          <div className="mt-1 text-xs text-muted-foreground">
            {incident.incident_category ? humanize(incident.incident_category) : "Not categorised yet"}
          </div>
        </td>
        <td className="px-4 py-3.5 align-top">
          <SeverityBadge severity={incident.severity} />
        </td>
        <td className="px-4 py-3.5 align-top">
          <StatusBadge status={incident.status} />
        </td>
        <td className="hidden px-4 py-3.5 align-top md:table-cell">
          {assignee ? (
            <span title={incident.assigned_to_email ?? undefined}>{assignee}</span>
          ) : (
            <span className="text-muted-foreground">
              Unassigned{paging.length ? ` (Paging ${paging.join(", ")})` : ""}
            </span>
          )}
        </td>
        <td className="hidden px-4 py-3.5 align-top font-mono text-xs whitespace-nowrap text-muted-foreground xl:table-cell">
          <span title={formatDateTime(incident.created_at)}>{formatTimeShort(incident.created_at)}</span>
          {incident.closed_at ? (
            <div className="mt-1" title={formatDateTime(incident.closed_at)}>
              closed {formatTimeShort(incident.closed_at)}
            </div>
          ) : null}
        </td>
        <td className="px-4 py-3.5 text-right align-top">{action}</td>
      </tr>
      {expanded ? (
        <tr className="border-b last:border-0">
          <td colSpan={7} className="px-4 pb-3">
            <IntakeList incidentId={incident.id} />
          </td>
        </tr>
      ) : null}
    </Fragment>
  );
}

function IntakeList({ incidentId }: { incidentId: string }) {
  const { api } = useAuth();
  const { data, error, loading } = useQuery(`intake-of:${incidentId}`, () => api.listIncidentIntake(incidentId));
  if (loading) return <p className="text-xs text-muted-foreground">Loading what came in…</p>;
  if (error) return <p className="text-xs text-destructive">Couldn&apos;t load the alerts and tickets: {error}</p>;
  if (!data?.length) return <p className="text-xs text-muted-foreground">Nothing came in for this one.</p>;
  return (
    <ul className="space-y-1" aria-label="What came in">
      {data.map((r) => (
        <IntakeItem key={r.id} record={r} />
      ))}
    </ul>
  );
}

function FilterField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <span className="block text-xs font-medium text-muted-foreground" aria-hidden>
        {label}
      </span>
      {children}
    </div>
  );
}
