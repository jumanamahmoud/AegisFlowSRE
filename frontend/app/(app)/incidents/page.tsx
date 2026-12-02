"use client";

import { Plus, RefreshCw, Search, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";

import { AssigneeControl } from "@/components/assignee-control";
import { ReviewBadge, SeverityBadge } from "@/components/incident-badges";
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
import type { IncidentStatus } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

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

export default function IncidentsPage() {
  const { api } = useAuth();
  const me = useMe();
  const router = useRouter();
  const canEdit = hasRole(me, "responder");
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const set = <K extends keyof Filters>(key: K, value: Filters[K]) => setFilters((f) => ({ ...f, [key]: value }));

  // Everything except the name search is filtered by the backend.
  const query = {
    status: filters.status || undefined,
    service_id: filters.service || undefined,
    severity: filters.severity || undefined,
    opened_from: localInputToIso(filters.from),
    opened_to: localInputToIso(filters.to),
    limit: 200,
  };
  const { data, error, loading, refresh } = useQuery(
    `incidents:${JSON.stringify(query)}`,
    () => api.listIncidents(query),
    { intervalMs: 15_000 },
  );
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

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Incidents</h1>
          <p className="text-sm text-muted-foreground">Newest first. The list refreshes every 15 seconds.</p>
        </div>
        {canEdit ? (
          <Link href="/alerts/new" className={buttonVariants({ size: "lg" })}>
            <Plus aria-hidden />
            Report an alert
          </Link>
        ) : null}
      </div>

      <div className="space-y-3 rounded-xl border bg-card p-4">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            type="search"
            aria-label="Search incidents by name"
            placeholder="Search by incident name, e.g. disk full"
            value={filters.search}
            onChange={(e) => set("search", e.target.value)}
            className="pl-9"
          />
        </div>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
          <FilterField label="Status">
            <Select aria-label="Filter by status" value={filters.status} onChange={(e) => set("status", e.target.value as IncidentStatus | "")}>
              <option value="">All</option>
              {CURRENT_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABELS[s]}
                </option>
              ))}
            </Select>
          </FilterField>
          <FilterField label="Service">
            <Select aria-label="Filter by service" value={filters.service} onChange={(e) => set("service", e.target.value)}>
              <option value="">All</option>
              {serviceOptions.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </Select>
          </FilterField>
          <FilterField label="Severity">
            <Select aria-label="Filter by severity" value={filters.severity} onChange={(e) => set("severity", e.target.value)}>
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
            {loading ? "Loading…" : `${rows.length} incident${rows.length === 1 ? "" : "s"}`}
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
              onClick={() => void refresh()}
              className="inline-flex items-center gap-1.5 text-muted-foreground hover:text-foreground"
            >
              <RefreshCw className="size-3.5" aria-hidden />
              Refresh
            </button>
          </div>
        </div>
      </div>

      {badRange ? <Alert tone="warning">&quot;Opened from&quot; is after &quot;Opened to&quot;, so nothing can match.</Alert> : null}
      {error ? <Alert tone="danger" title="Couldn't load incidents">{error}</Alert> : null}

      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full text-sm">
          <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-4 py-2.5 font-medium">Incident</th>
              <th scope="col" className="hidden px-4 py-2.5 font-medium md:table-cell">Service</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Severity</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Status</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Assigned to</th>
              <th scope="col" className="hidden px-4 py-2.5 font-medium whitespace-nowrap lg:table-cell">Opened</th>
              <th scope="col" className="hidden px-4 py-2.5 font-medium whitespace-nowrap lg:table-cell">Closed</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-muted-foreground">
                  Loading incidents…
                </td>
              </tr>
            ) : data && rows.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-muted-foreground">
                  {filtered ? "No incidents match these filters." : "No incidents yet."}
                </td>
              </tr>
            ) : (
              rows.map((incident) => (
                <tr
                  key={incident.id}
                  onClick={() => router.push(`/incidents/${incident.id}`)}
                  className="cursor-pointer border-b last:border-0 hover:bg-muted/40"
                >
                  <td className="px-4 py-3 md:max-w-72">
                    <Link
                      href={`/incidents/${incident.id}`}
                      className="font-medium hover:underline"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {incidentTitle(incident)}
                    </Link>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className="text-xs text-muted-foreground lg:hidden">
                        <span className="md:hidden">{incident.service_id} · </span>
                        Opened {formatDateTime(incident.created_at)}
                      </span>
                      {incident.needs_review ? <ReviewBadge /> : null}
                      {incident.incident_category ? (
                        <span className="text-xs text-muted-foreground">{humanize(incident.incident_category)}</span>
                      ) : null}
                      {incident.grouped_services.length ? (
                        <span className="text-xs text-muted-foreground">
                          +{incident.grouped_services.length} related
                        </span>
                      ) : null}
                    </div>
                  </td>
                  <td className="hidden px-4 py-3 font-mono text-xs md:table-cell">{incident.service_id}</td>
                  <td className="px-4 py-3">
                    <SeverityBadge severity={incident.severity} />
                  </td>
                  <td className="px-4 py-3">
                    <StatusControl incident={incident} onChanged={() => void refresh()} />
                  </td>
                  <td className="px-4 py-3">
                    <AssigneeControl incident={incident} people={people.data} onChanged={() => void refresh()} />
                  </td>
                  <td className="hidden px-4 py-3 whitespace-nowrap text-muted-foreground lg:table-cell">
                    {formatDateTime(incident.created_at)}
                  </td>
                  <td className="hidden px-4 py-3 whitespace-nowrap text-muted-foreground lg:table-cell">
                    {incident.closed_at ? formatDateTime(incident.closed_at) : "—"}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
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
