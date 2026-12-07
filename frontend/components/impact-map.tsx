"use client";

// A picture of the services around an incident (FR-31): what the alerting
// service depends on, the service itself, and the services that could be
// affected, one row per step away. Arrows point the way a failure spreads.
// Built from what triage saw when it analysed the incident (the analysis's
// service_context and blast_radius), plus the incident's grouping result
// and which services have active incidents of their own right now.

import { cn } from "cn";
import { ArrowDown } from "lucide-react";
import Link from "next/link";

import type { Analysis, Incident, ServiceRef } from "@/lib/types";

/** Most boxes shown in one row before "+N more". */
export const ROW_LIMIT = 8;

export interface ImpactNode {
  key: string;
  label: string;
  detail?: string;
  /** The shared component grouping pointed to. */
  cause?: boolean;
  /** Its alert was grouped into this incident, or it has an active incident of its own. */
  alerting?: boolean;
  /** Its own newest active incident (when it isn't grouped into this one). */
  incidentId?: string;
  /** How many active incidents it has. */
  incidentCount?: number;
  /** Its page under Services, when its id is known. */
  serviceHref?: string;
}

/** Active incidents elsewhere, by service id: the newest one and how many. */
export type AlertingElsewhere = Record<string, { incidentId: string; count: number }>;

/** What the page knows besides the analysis. */
export interface ImpactContext {
  /** Service map names and ids, to recognise older analyses that saved names only. */
  services?: { id: string; name: string }[];
  alertingElsewhere?: AlertingElsewhere;
}

export interface ImpactRow {
  title: string;
  nodes: ImpactNode[];
  hidden: number;
}

export interface ImpactLayers {
  dependencies: ImpactRow | null;
  service: ImpactNode;
  affected: ImpactRow[];
  /** Grouped-in services the map doesn't list downstream: they share a dependency. */
  alsoAlerting: ImpactRow | null;
}

function nodeId(ref: ServiceRef): string {
  return ref.id ?? ref.name ?? "?";
}

/** Active incidents, as a newest-first list, grouped by service (not counting ``exceptId``). */
export function alertingByService(
  incidents: { id: string; service_id: string; created_at: string }[],
  exceptId?: string,
): AlertingElsewhere {
  const out: AlertingElsewhere = {};
  const newestFirst = [...incidents].sort((a, b) => b.created_at.localeCompare(a.created_at));
  for (const inc of newestFirst) {
    if (inc.id === exceptId) continue;
    const seen = out[inc.service_id];
    if (seen) seen.count += 1;
    else out[inc.service_id] = { incidentId: inc.id, count: 1 };
  }
  return out;
}

function limit(title: string, nodes: ImpactNode[]): ImpactRow {
  return { title, nodes: nodes.slice(0, ROW_LIMIT), hidden: Math.max(0, nodes.length - ROW_LIMIT) };
}

/** Lay the services out in rows. Returns null when there is nothing to draw. */
export function impactLayers(
  incident: Pick<Incident, "service_id" | "probable_cause" | "grouped_services">,
  analysis: Pick<Analysis, "service_context" | "blast_radius"> | undefined,
  context: ImpactContext = {},
): ImpactLayers | null {
  const cause = incident.probable_cause;
  const grouped = new Set(incident.grouped_services);
  const idByName = new Map<string, string>();
  for (const svc of context.services ?? []) {
    idByName.set(svc.name.toLowerCase(), svc.id);
    idByName.set(svc.id.toLowerCase(), svc.id);
  }
  // The service id behind a box: older analyses saved only the display name.
  const knownId = (ref: ServiceRef) => ref.id ?? (ref.name ? idByName.get(ref.name.toLowerCase()) : undefined);
  const serviceId = (ref: ServiceRef) => knownId(ref) ?? ref.name ?? "?";
  const elsewhere = context.alertingElsewhere ?? {};
  const hrefFor = (id: string | undefined) => (id ? `/services/${encodeURIComponent(id)}` : undefined);
  // "Also alerting": grouped into this incident, or its own active incident. Either way,
  // link its own newest active incident when it has one.
  const alertingFor = (id: string): Pick<ImpactNode, "alerting" | "incidentId" | "incidentCount"> => {
    const other = elsewhere[id];
    if (!grouped.has(id) && !other) return {};
    return other ? { alerting: true, incidentId: other.incidentId, incidentCount: other.count } : { alerting: true };
  };
  const isCause = (ref: ServiceRef) =>
    !!cause && (ref.id === cause.id || (!!cause.name && ref.name === cause.name) || ref.name === cause.id);

  const dependencies: ImpactNode[] = (analysis?.service_context ?? []).map((d) => ({
    key: `dep:${nodeId(d)}`,
    label: d.name ?? d.id ?? "?",
    detail: [d.type, d.protocol].filter(Boolean).join(" · ") || undefined,
    cause: isCause(d),
    serviceHref: hrefFor(knownId(d)),
    ...alertingFor(serviceId(d)),
  }));
  // The probable cause may be further away than a direct dependency: show it anyway.
  if (cause && cause.id !== incident.service_id && !dependencies.some((d) => d.cause)) {
    const inBlast = (analysis?.blast_radius ?? []).some(isCause);
    if (!inBlast) {
      dependencies.unshift({
        key: `dep:${cause.id}`,
        label: cause.name || cause.id,
        detail: "shared dependency",
        cause: true,
        serviceHref: hrefFor(cause.id),
        ...alertingFor(cause.id),
      });
    }
  }

  const byHops = new Map<number, ImpactNode[]>();
  for (const s of analysis?.blast_radius ?? []) {
    const hops = Math.max(1, s.hops ?? 1);
    const id = nodeId(s);
    const nodes = byHops.get(hops) ?? [];
    nodes.push({
      key: `hop:${id}`,
      label: s.name ?? s.id ?? "?",
      detail: s.name && s.id && s.name !== s.id ? s.id : undefined,
      cause: isCause(s),
      serviceHref: hrefFor(knownId(s)),
      ...alertingFor(serviceId(s)),
    });
    byHops.set(hops, nodes);
  }
  // Grouped services that the map didn't list as affected still alerted together.
  const listed = new Set([...(analysis?.blast_radius ?? []), ...(analysis?.service_context ?? [])].map(serviceId));
  const extra = [...grouped].filter((id) => id !== incident.service_id && !listed.has(id));

  const affected = [...byHops.entries()]
    .sort(([a], [b]) => a - b)
    .map(([hops, nodes]) => limit(hops === 1 ? "Depend on it directly" : `${hops} steps away`, nodes));
  const alsoAlerting = extra.length
    ? limit("Also alerting, through a shared dependency", extra.map((id) => ({ key: `grp:${id}`, label: id, serviceHref: hrefFor(id), ...alertingFor(id) })))
    : null;

  if (!dependencies.length && !affected.length && !alsoAlerting) return null;
  return {
    dependencies: dependencies.length ? limit("It depends on", dependencies) : null,
    service: {
      key: `svc:${incident.service_id}`,
      label: incident.service_id,
      detail: "the alerting service",
      serviceHref: hrefFor(incident.service_id),
    },
    affected,
    alsoAlerting,
  };
}

function Node({ node, main }: { node: ImpactNode; main?: boolean }) {
  return (
    <li
      className={cn(
        "min-w-0 max-w-full rounded-lg border px-2.5 py-1.5 text-left text-xs",
        main
          ? "border-red-300 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950/60 dark:text-red-100"
          : node.cause
            ? "border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-100"
            : "bg-background",
      )}
    >
      {node.serviceHref ? (
        <Link
          href={node.serviceHref}
          className={cn("block truncate font-medium underline-offset-2 hover:underline", main && "font-mono text-sm")}
          title={`Open ${node.label} under Services`}
        >
          {node.label}
        </Link>
      ) : (
        <span className={cn("block truncate font-medium", main && "font-mono text-sm")}>{node.label}</span>
      )}
      {node.detail ? <span className="block truncate text-[11px] opacity-75">{node.detail}</span> : null}
      {node.cause || node.alerting ? (
        <span className="mt-0.5 flex flex-wrap gap-1">
          {node.cause ? (
            <span className="rounded bg-amber-200/70 px-1 text-[10px] font-semibold tracking-wide text-amber-950 uppercase dark:bg-amber-800/70 dark:text-amber-50">
              Probable cause
            </span>
          ) : null}
          {node.alerting ? (
            node.incidentId ? (
              <Link
                href={`/incidents/${node.incidentId}`}
                className="rounded bg-red-200/70 px-1 text-[10px] font-semibold tracking-wide text-red-950 uppercase underline-offset-2 hover:underline dark:bg-red-900/70 dark:text-red-50"
                aria-label={`Also alerting: open ${node.label}'s ${node.incidentCount && node.incidentCount > 1 ? `newest of ${node.incidentCount} active incidents` : "active incident"}`}
              >
                Also alerting{node.incidentCount && node.incidentCount > 1 ? ` · ${node.incidentCount}` : ""}
              </Link>
            ) : node.serviceHref ? (
              // Grouped into this incident and no incident of its own: open the service.
              <Link
                href={node.serviceHref}
                className="rounded bg-red-200/70 px-1 text-[10px] font-semibold tracking-wide text-red-950 uppercase underline-offset-2 hover:underline dark:bg-red-900/70 dark:text-red-50"
                aria-label={`Also alerting: its alert is part of this incident. Open ${node.label} under Services`}
              >
                Also alerting
              </Link>
            ) : (
              <span className="rounded bg-red-200/70 px-1 text-[10px] font-semibold tracking-wide text-red-950 uppercase dark:bg-red-900/70 dark:text-red-50">
                Also alerting
              </span>
            )
          ) : null}
        </span>
      ) : null}
    </li>
  );
}

function Row({ row, main }: { row: { title: string; nodes: ImpactNode[]; hidden: number }; main?: boolean }) {
  return (
    <section className="flex flex-col items-center gap-1.5" aria-label={row.title}>
      <h3 className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{row.title}</h3>
      <ul className="flex max-w-full flex-wrap justify-center gap-1.5">
        {row.nodes.map((n) => (
          <Node key={n.key} node={n} main={main} />
        ))}
        {row.hidden ? (
          <li className="self-center px-1 text-xs text-muted-foreground">+{row.hidden} more</li>
        ) : null}
      </ul>
    </section>
  );
}

function Arrow({ label }: { label: string }) {
  return (
    <div className="flex items-center justify-center gap-1.5 py-1 text-[11px] text-muted-foreground">
      <ArrowDown className="size-4" aria-hidden />
      <span>{label}</span>
    </div>
  );
}

export function ImpactMap({ layers }: { layers: ImpactLayers }) {
  return (
    <div className="flex flex-col items-stretch" role="group" aria-label="Services around this incident">
      {layers.dependencies ? (
        <>
          <Row row={layers.dependencies} />
          <Arrow label="a failure here hits" />
        </>
      ) : null}
      <Row row={{ title: "Alerting", nodes: [layers.service], hidden: 0 }} main />
      {layers.affected.map((row, i) => (
        <div key={row.title} className="flex flex-col">
          <Arrow label={i === 0 ? "and can spread to" : "then"} />
          <Row row={row} />
        </div>
      ))}
      {layers.alsoAlerting ? (
        <div className="mt-3 border-t pt-3">
          <Row row={layers.alsoAlerting} />
        </div>
      ) : null}
    </div>
  );
}
