"use client";

// Alerts & tickets: every piece of work, one row per incident, marked by what
// opened it (an alert from a monitoring tool, a ticket a person filed, or the
// API). Each row expands to show the alerts and tickets behind it.

import { cn } from "cn";
import { Bell, ChevronDown, ChevronRight, Plus, RefreshCw, Search, UserRound, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Fragment, Suspense, useMemo, useState } from "react";

import { AssigneeControl } from "@/components/assignee-control";
import { ReviewBadge, SeverityBadge } from "@/components/incident-badges";
import { MyOncallCard } from "@/components/oncall";
import { IntakeItem, TypeBadge, intakeSummary, isTicketSource } from "@/components/intake-item";
import { StatusControl } from "@/components/status-control";
import { buttonVariants } from "@/components/ui/button";
import { Alert, Input, Select } from "@/components/ui/field";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import {
  CURRENT_STATUSES,
  STATUS_LABELS,
  formatDateTime,
  humanize,
  incidentTitle,
  localInputToIso,
  matchesSearch,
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
  // Shortcuts from "Your on-call": ?assigned=me|none, ?review=1, ?status=open.
  const assigned = params.get("assigned");
  const reviewOnly = params.get("review") === "1";
  const statusParam = params.get("status");
  const shortcut = [
    assigned === "me" ? "assigned to me" : assigned === "none" ? "unassigned" : null,
    reviewOnly ? "waiting for review" : null,
    statusParam ? `status ${statusParam}` : null,
  ].filter(Boolean);

  const canEdit = hasRole(me, "responder");
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const set = <K extends keyof Filters>(key: K, value: Filters[K]) => setFilters((f) => ({ ...f, [key]: value }));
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
  const services = useQuery("services", () => api.listServices());
  const people = useQuery("people", () => api.listPeople(), { enabled: canEdit });

  const rows = useMemo(() => (data ?? []).filter((i) => matchesSearch(i, filters.search)), [data, filters.search]);
  const serviceOptions = useMemo(() => {
    const ids = new Set<string>((services.data ?? []).filter((s) => !s.retired_at).map((s) => s.id));
    for (const i of data ?? []) ids.add(i.service_id);
    if (filters.service) ids.add(filters.service);
    return [...ids].sort();
  }, [services.data, data, filters.service]);

  const filtered = JSON.stringify(filters) !== JSON.stringify(NO_FILTERS);
  const badRange = !!filters.from && !!filters.to && filters.from > filters.to;

  const c = counts.data;
  const tabs: {
    origin: IncidentOrigin | undefined;
    label: string;
    count: number | undefined;
    icon?: React.ReactNode;
  }[] = [
    { origin: undefined, label: "All", count: c ? c.alert + c.ticket : undefined },
    { origin: "alert", label: "Alerts", count: c?.alert, icon: <Bell className="size-3.5" aria-hidden /> },
    { origin: "ticket", label: "Tickets", count: c?.ticket, icon: <UserRound className="size-3.5" aria-hidden /> },
  ];
  const total = c ? (origin ? c[origin] : c.alert + c.ticket) : undefined;
  const noun = origin === "alert" ? "alert" : origin === "ticket" ? "ticket" : "item";

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Alerts &amp; tickets</h1>
          <p className="max-w-2xl text-sm text-muted-foreground">
            <strong className="font-medium text-foreground">Alerts</strong> arrive on their own from your monitoring
            tools. <strong className="font-medium text-foreground">Tickets</strong> are problems people report by hand,
            such as a customer complaint no tool caught. Each row is one piece of work, marked by what opened it;
            repeats and related reports join it instead of adding rows. Newest first; the list refreshes every 15
            seconds.
          </p>
        </div>
        <div className="flex flex-col items-end gap-1.5">
          {canEdit ? (
            <Link href="/tickets/new" className={buttonVariants({ size: "lg" })}>
              <Plus aria-hidden />
              File a ticket
            </Link>
          ) : null}
          <span className="text-xs text-muted-foreground">
            Alerts: point a monitoring tool at <code className="font-mono">/alerts/webhooks/&lt;tool&gt;</code>
          </span>
        </div>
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

      <div role="tablist" aria-label="Show" className="flex flex-wrap gap-1 border-b">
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
                "-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm",
                active
                  ? "border-foreground font-medium text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {t.icon}
              {t.label}
              {t.count !== undefined ? (
                <span className="rounded-full bg-muted px-1.5 text-xs text-muted-foreground tabular-nums">
                  {t.count}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      <div className="space-y-3 rounded-xl border bg-card p-4">
        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            aria-label="Search by name"
            placeholder="Search by name, e.g. disk full"
            value={filters.search}
            onChange={(e) => set("search", e.target.value)}
            className="pl-9"
          />
        </div>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
          <FilterField label="Status">
            <Select
              aria-label="Filter by status"
              value={filters.status}
              onChange={(e) => set("status", e.target.value as IncidentStatus | "")}
            >
              <option value="">All</option>
              {CURRENT_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABELS[s]}
                </option>
              ))}
            </Select>
          </FilterField>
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
          <FilterField label="Severity">
            <Select
              aria-label="Filter by severity"
              value={filters.severity}
              onChange={(e) => set("severity", e.target.value)}
            >
              <option value="">All</option>
              {SEVERITIES.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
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
              onClick={() => {
                void refresh();
                void counts.refresh();
              }}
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

      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full text-sm">
          <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="border-l-4 border-l-transparent px-4 py-2.5 font-medium">
                Type
              </th>
              <th scope="col" className="px-4 py-2.5 font-medium">
                What happened
              </th>
              <th scope="col" className="hidden px-4 py-2.5 font-medium xl:table-cell">
                Service
              </th>
              <th scope="col" className="px-4 py-2.5 font-medium">
                Severity
              </th>
              <th scope="col" className="px-4 py-2.5 font-medium">
                Status
              </th>
              <th scope="col" className="px-4 py-2.5 font-medium">
                Assigned to
              </th>
              <th scope="col" className="hidden px-4 py-2.5 font-medium whitespace-nowrap lg:table-cell">
                Opened · Closed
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
                  expanded={open.has(incident.id)}
                  onToggle={() => toggle(incident.id)}
                  onOpen={() => router.push(`/incidents/${incident.id}`)}
                  onChanged={() => void refresh()}
                />
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Row({
  incident,
  people,
  expanded,
  onToggle,
  onOpen,
  onChanged,
}: {
  incident: Incident;
  people: Person[] | undefined;
  expanded: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onChanged: () => void;
}) {
  const ticket = isTicketSource(incident.source);
  const intake = incident.intake ?? { alerts: 0, tickets: 0 };
  const fedBy = intakeSummary(intake);
  const stripe = ticket ? "border-l-violet-400" : "border-l-transparent";
  return (
    <Fragment>
      <tr
        onClick={onOpen}
        data-kind={ticket ? "ticket" : "alert"}
        className={cn("cursor-pointer hover:bg-muted/40", expanded ? "" : "border-b last:border-0")}
      >
        <td className={cn("border-l-4 px-4 py-3 align-top", stripe)}>
          <TypeBadge source={incident.source} />
        </td>
        <td className="px-4 py-3 align-top md:max-w-80">
          <Link
            href={`/incidents/${incident.id}`}
            className="font-medium hover:underline"
            onClick={(e) => e.stopPropagation()}
          >
            {incidentTitle(incident)}
          </Link>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted-foreground xl:hidden">{incident.service_id}</span>
            <span className="text-xs text-muted-foreground lg:hidden">
              · Opened {formatDateTime(incident.created_at)}
            </span>
            {incident.needs_review ? <ReviewBadge /> : null}
            {incident.incident_category ? (
              <span className="text-xs text-muted-foreground">{humanize(incident.incident_category)}</span>
            ) : null}
            {incident.grouped_services.length ? (
              <span className="text-xs text-muted-foreground">+{incident.grouped_services.length} related</span>
            ) : null}
          </div>
          {fedBy ? (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={(e) => {
                e.stopPropagation();
                onToggle();
              }}
              className="mt-1 inline-flex items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground"
            >
              {expanded ? (
                <ChevronDown className="size-3.5" aria-hidden />
              ) : (
                <ChevronRight className="size-3.5" aria-hidden />
              )}
              {expanded ? "Hide" : "Show"} {fedBy}
            </button>
          ) : null}
        </td>
        <td className="hidden px-4 py-3 align-top font-mono text-xs xl:table-cell">{incident.service_id}</td>
        <td className="px-4 py-3 align-top">
          <SeverityBadge severity={incident.severity} />
        </td>
        <td className="px-4 py-3 align-top">
          <StatusControl incident={incident} onChanged={onChanged} />
        </td>
        <td className="px-4 py-3 align-top">
          <AssigneeControl incident={incident} people={people} onChanged={onChanged} />
        </td>
        <td className="hidden px-4 py-3 align-top whitespace-nowrap text-muted-foreground lg:table-cell">
          <div>{formatDateTime(incident.created_at)}</div>
          <div className="text-xs">
            {incident.closed_at ? `Closed ${formatDateTime(incident.closed_at)}` : "Not closed"}
          </div>
        </td>
      </tr>
      {expanded ? (
        <tr className="border-b last:border-0">
          <td className={cn("border-l-4", stripe)} />
          <td colSpan={6} className="px-4 pb-3">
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
