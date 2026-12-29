"use client";

// The status page (FR-25): what works, what doesn't, and what responders have
// told people. No alert text, logs or AI analysis: only what someone approved.

import { cn } from "cn";
import { CircleCheck, TriangleAlert, Wrench } from "lucide-react";
import Link from "next/link";

import { UpdateList } from "@/components/stakeholder-update";
import { Badge } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert } from "@/components/ui/field";
import { useAuth } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import type { StatusPageData, StatusPageIncident } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

const LOOK = {
  working: { label: "Working", tone: "success", icon: CircleCheck, color: "text-emerald-600 dark:text-emerald-400" },
  problem: { label: "Having problems", tone: "danger", icon: TriangleAlert, color: "text-red-600 dark:text-red-400" },
  maintenance: { label: "Under maintenance", tone: "info", icon: Wrench, color: "text-sky-600 dark:text-sky-400" },
} as const;

function Summary({ data }: { data: StatusPageData }) {
  const count = (s: keyof typeof LOOK) => data.services.filter((x) => x.status === s).length;
  const problems = count("problem");
  const kind = problems ? "problem" : count("maintenance") ? "maintenance" : "working";
  const { icon: Icon, color } = LOOK[kind];
  const services = (n: number) => `${n} ${n === 1 ? "service" : "services"}`;
  return (
    <div className="flex items-center gap-3 rounded-xl border bg-card p-5 shadow-xs">
      <Icon className={cn("size-7 shrink-0", color)} aria-hidden />
      <p className="text-xl font-bold tracking-tight">
        {kind === "problem"
          ? `${services(problems)} having problems`
          : kind === "maintenance"
            ? `${services(count("maintenance"))} under maintenance, the rest working`
            : "No known problems"}
      </p>
    </div>
  );
}

function IncidentUpdates({ incident, names }: { incident: StatusPageIncident; names: Map<string, string> }) {
  return (
    <article aria-label={incident.ref} className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-semibold">{incident.service_ids.map((s) => names.get(s) ?? s).join(", ")}</h3>
        <span className="text-xs text-muted-foreground">
          <Link href={`/incidents/${incident.incident_id}`} className="font-mono underline underline-offset-4">
            {incident.ref}
          </Link>{" "}
          · started {formatDateTime(incident.started_at)}
        </span>
      </div>
      <UpdateList updates={incident.updates} />
    </article>
  );
}

export default function StatusPage() {
  const { api } = useAuth();
  const page = useQuery("status-page", () => api.statusPage(), { intervalMs: 30_000 });
  const data = page.data;
  const names = new Map((data?.services ?? []).map((s) => [s.id, s.name]));
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Status</h1>
        <p className="mt-1 text-sm text-muted-foreground">What is working now, and what responders say about problems.</p>
      </div>
      {page.error ? (
        <Alert tone={data ? "warning" : "danger"} title={data ? "This may be out of date" : "Couldn't load the status page"}>
          {page.error}
        </Alert>
      ) : null}
      {!data ? (
        page.error ? null : (
          <p role="status" className="py-10 text-center text-sm text-muted-foreground">
            Loading…
          </p>
        )
      ) : (
        <>
          <Summary data={data} />
          {data.current.length ? (
            <Card aria-label="Happening now">
              <CardHeader title="Happening now" />
              <CardBody className="space-y-6">
                {data.current.map((i) => (
                  <IncidentUpdates key={i.incident_id} incident={i} names={names} />
                ))}
              </CardBody>
            </Card>
          ) : null}
          <div className="grid items-start gap-6 lg:grid-cols-12">
            <Card aria-label="Services" className="lg:col-span-5">
              <CardHeader title="Services" />
              <CardBody>
                {data.services_known ? null : (
                  <Alert tone="warning" className="mb-3">
                    The full list of services can&apos;t be read right now.
                  </Alert>
                )}
                {data.services.length ? (
                  <ul className="divide-y">
                    {data.services.map((s) => (
                      <li key={s.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                        <span className="min-w-0 break-words">
                          {s.name}
                          {s.until ? (
                            <span className="block text-xs text-muted-foreground">Until {formatDateTime(s.until)}</span>
                          ) : null}
                        </span>
                        <Badge tone={LOOK[s.status].tone}>{LOOK[s.status].label}</Badge>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-muted-foreground">No services yet.</p>
                )}
              </CardBody>
            </Card>
            <Card aria-label="Last 14 days" className="lg:col-span-7">
              <CardHeader title="Last 14 days" description="Problems that are over" />
              <CardBody className="space-y-6">
                {data.recent.length ? (
                  data.recent.map((i) => <IncidentUpdates key={i.incident_id} incident={i} names={names} />)
                ) : (
                  <p className="text-sm text-muted-foreground">Nothing was reported.</p>
                )}
              </CardBody>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}
