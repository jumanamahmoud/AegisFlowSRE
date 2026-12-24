"use client";

// A record of setup and account changes (incident events stay on each incident's timeline).

import { useState } from "react";

import { AdminOnly } from "@/components/admin-only";
import { Badge } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert, Select } from "@/components/ui/field";
import { useAuth } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import type { HistoryArea, HistoryEntry } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

const AREAS: { value: HistoryArea; label: string }[] = [
  { value: "people", label: "People and roles" },
  { value: "keys", label: "API keys" },
  { value: "oncall", label: "On-call and paging" },
  { value: "maintenance", label: "Maintenance" },
  { value: "services", label: "Services" },
  { value: "triage", label: "Triage setup" },
  { value: "runbooks", label: "Runbooks" },
  { value: "actions", label: "Actions" },
];
const AREA_LABEL = Object.fromEntries(AREAS.map((a) => [a.value, a.label])) as Record<HistoryArea, string>;

export default function HistoryPage() {
  return (
    <AdminOnly>
      <History />
    </AdminOnly>
  );
}

function History() {
  const { api } = useAuth();
  const [days, setDays] = useState(30);
  const [area, setArea] = useState<HistoryArea | "">("");
  const history = useQuery(`history:${days}:${area}`, () => api.history(days, area || undefined));
  const adminChanges = useQuery("history:admin:30", () => api.history(30, "people"));
  const access = (adminChanges.data ?? []).filter((e) => e.admin_access);

  return (
    <>
      <div>
        <h2 className="text-lg font-semibold tracking-tight">History</h2>
        <p className="text-sm text-muted-foreground">
          Who changed what in the setup: people and roles, API keys, on-call, maintenance, services, triage, runbooks and allowed actions. Changes
          to incidents are on each incident&apos;s timeline.
        </p>
      </div>

      <Card>
        <CardHeader
          title="Administrator changes"
          description="Who gained or lost administrator rights in the last 30 days. Check anything you didn't expect."
        />
        <CardBody>
          {adminChanges.error ? <Alert tone="danger">{adminChanges.error}</Alert> : null}
          {!adminChanges.data ? (
            <p className="text-sm text-muted-foreground" role="status">
              Loading…
            </p>
          ) : access.length ? (
            <EntryList entries={access} label="Administrator changes" />
          ) : (
            <p className="text-sm text-muted-foreground">No changes to administrator rights in the last 30 days.</p>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="All changes"
          description="Newest first"
          action={
            <div className="flex flex-wrap gap-2">
              <Select
                aria-label="Show changes to"
                className="w-auto"
                value={area}
                onChange={(e) => setArea(e.target.value as HistoryArea | "")}
              >
                <option value="">Everything</option>
                {AREAS.map((a) => (
                  <option key={a.value} value={a.value}>
                    {a.label}
                  </option>
                ))}
              </Select>
              <Select
                aria-label="Period"
                className="w-auto"
                value={String(days)}
                onChange={(e) => setDays(Number(e.target.value))}
              >
                <option value="7">Last 7 days</option>
                <option value="30">Last 30 days</option>
                <option value="90">Last 90 days</option>
                <option value="365">Last year</option>
              </Select>
            </div>
          }
        />
        <CardBody>
          {history.error ? <Alert tone="danger">{history.error}</Alert> : null}
          {!history.data ? (
            <p className="text-sm text-muted-foreground" role="status">
              Loading…
            </p>
          ) : history.data.length ? (
            <EntryList entries={history.data} label="All changes" showArea />
          ) : (
            <p className="text-sm text-muted-foreground">Nothing changed in this period.</p>
          )}
        </CardBody>
      </Card>
    </>
  );
}

function EntryList({ entries, label, showArea = false }: { entries: HistoryEntry[]; label: string; showArea?: boolean }) {
  return (
    <ul className="divide-y text-sm" aria-label={label}>
      {entries.map((e, i) => (
        <li key={`${e.occurred_at}-${e.event_type}-${i}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2.5">
          <span className="w-40 shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
            {formatDateTime(e.occurred_at)}
          </span>
          <span className="min-w-0 flex-1 break-words">
            {e.summary}
            <span className="text-xs text-muted-foreground"> · by {e.actor ?? "the system"}</span>
          </span>
          {showArea ? <Badge tone={e.admin_access ? "warning" : "neutral"}>{AREA_LABEL[e.area]}</Badge> : null}
        </li>
      ))}
    </ul>
  );
}
