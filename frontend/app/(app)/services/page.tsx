"use client";

import { cn } from "cn";
import { Search, Upload } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";

import { TierBadge } from "@/components/service-facts";
import { ServicePanel } from "@/components/service-panel";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Alert, Input, Select } from "@/components/ui/field";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { type Tone, humanize, searchKey, severityLevel, severityTone } from "@/lib/format";
import type { Incident, Service } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

const TIER_ORDER = ["critical", "standard", "low"];

interface ServiceState {
  label: string;
  tone: Tone;
}

/**
 * What a service is going through right now, from its current incidents:
 * the worst Open one ("1 Critical"), else "Being fixed" (Mitigating), else "None".
 */
function serviceState(open: Incident[], mitigating: Incident[]): ServiceState {
  if (open.length) {
    const worst = Math.max(...open.map((i) => severityLevel(i.severity) ?? -1));
    if (worst < 0) return { label: `${open.length} open`, tone: "danger" };
    const atWorst = open.filter((i) => severityLevel(i.severity) === worst);
    const severity = atWorst[0].severity ?? "";
    return { label: `${atWorst.length} ${severity}`, tone: severityTone(severity) };
  }
  if (mitigating.length) return { label: "Being fixed", tone: "info" };
  return { label: "None", tone: "success" };
}

function byService(list: Incident[] | undefined): Map<string, Incident[]> {
  const map = new Map<string, Incident[]>();
  for (const i of list ?? []) map.set(i.service_id, [...(map.get(i.service_id) ?? []), i]);
  return map;
}

export default function ServicesPage() {
  const { api } = useAuth();
  const me = useMe();
  const admin = hasRole(me, "admin");
  const services = useQuery("services", () => api.listServices());
  const open = useQuery("services-open", () => api.listIncidents({ status: "open", limit: 200 }), {
    intervalMs: 30_000,
  });
  const mitigating = useQuery("services-mitigating", () => api.listIncidents({ status: "mitigating", limit: 200 }), {
    intervalMs: 30_000,
  });
  const [search, setSearch] = useState("");
  const [tier, setTier] = useState("all");
  const [picked, setPicked] = useState<string | null>(null);

  const tiers = useMemo(() => {
    const found = new Set((services.data ?? []).map((s) => s.tier?.toLowerCase()).filter((t): t is string => !!t));
    return [...TIER_ORDER, ...[...found].filter((t) => !TIER_ORDER.includes(t)).sort()];
  }, [services.data]);

  const shown = useMemo(() => {
    const q = searchKey(search);
    return (services.data ?? []).filter(
      (s) =>
        (tier === "all" || (s.tier ?? "").toLowerCase() === tier) &&
        (!q || searchKey(`${s.name} ${s.id} ${s.purpose ?? ""}`).includes(q)),
    );
  }, [services.data, search, tier]);

  const openBy = useMemo(() => byService(open.data), [open.data]);
  const mitigatingBy = useMemo(() => byService(mitigating.data), [mitigating.data]);
  const selected = shown.find((s) => s.id === picked)?.id ?? shown[0]?.id ?? null;

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Services &amp; service map</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            The dependency map, with its full history, and the service facts sent to triage with every alert.
          </p>
        </div>
        {admin ? (
          <Link href="/triage/profiles" className={buttonVariants({ variant: "outline", size: "lg", className: "rounded-lg" })}>
            <Upload aria-hidden />
            Import from profile
          </Link>
        ) : null}
      </div>

      {services.error ? (
        <Alert tone="danger" title="Couldn't load the service map">
          {services.error}
        </Alert>
      ) : services.loading || !services.data ? (
        <p className="py-10 text-center text-sm text-muted-foreground" role="status">
          Loading services…
        </p>
      ) : services.data.length === 0 ? (
        <Alert tone="info" title="The service map is empty">
          {admin ? (
            <>
              <Link href="/triage/profiles" className="underline underline-offset-4">
                Upload a system profile
              </Link>{" "}
              to fill it.
            </>
          ) : (
            "An administrator can fill it by uploading a system profile."
          )}
        </Alert>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden
              />
              <Input
                type="search"
                aria-label="Filter services"
                placeholder="Filter services…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-64 pl-9"
              />
            </div>
            <Select aria-label="Filter by tier" value={tier} onChange={(e) => setTier(e.target.value)} className="w-auto">
              <option value="all">All tiers</option>
              {tiers.map((t) => (
                <option key={t} value={t}>
                  {humanize(t)}
                </option>
              ))}
            </Select>
            {open.error || mitigating.error ? (
              <span className="text-xs text-destructive">Couldn&apos;t load incidents, so status is missing.</span>
            ) : null}
          </div>

          <div className="grid items-start gap-6 lg:grid-cols-12">
            <div className="overflow-x-auto rounded-xl border bg-card shadow-xs lg:col-span-7">
              <table className="w-full text-left text-sm">
                <thead className="border-b bg-muted/60 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  <tr>
                    <th scope="col" className="px-4 py-2.5">
                      Service
                    </th>
                    <th scope="col" className="px-4 py-2.5">
                      Tier
                    </th>
                    <th scope="col" className="px-4 py-2.5">
                      Dependencies
                    </th>
                    <th
                      scope="col"
                      className="px-4 py-2.5"
                      title="This service's active incidents: the most severe one still waiting to be picked up, or Being fixed"
                    >
                      Open incidents
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {shown.map((s) => (
                    <ServiceRow
                      key={s.id}
                      service={s}
                      selected={s.id === selected}
                      onSelect={() => setPicked(s.id)}
                      state={
                        open.data && mitigating.data
                          ? serviceState(openBy.get(s.id) ?? [], mitigatingBy.get(s.id) ?? [])
                          : null
                      }
                    />
                  ))}
                  {!shown.length ? (
                    <tr>
                      <td colSpan={4} className="px-4 py-8 text-center text-muted-foreground">
                        No services match.
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            <aside className="lg:col-span-5">{selected ? <ServicePanel key={selected} serviceId={selected} /> : null}</aside>
          </div>
        </>
      )}
    </div>
  );
}

function ServiceRow({
  service: s,
  selected,
  onSelect,
  state,
}: {
  service: Service;
  selected: boolean;
  onSelect: () => void;
  state: ServiceState | null;
}) {
  return (
    <tr onClick={onSelect} className={cn("cursor-pointer transition-colors", selected ? "bg-accent/70" : "hover:bg-muted/50")}>
      <td className="px-4 py-3.5">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSelect();
          }}
          aria-pressed={selected}
          className="block rounded-sm text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <span className="block font-mono text-[13px] font-bold">{s.id}</span>
          <span className="block text-sm text-muted-foreground">{s.purpose ?? s.name}</span>
        </button>
      </td>
      <td className="px-4 py-3.5">
        <TierBadge tier={s.tier} />
      </td>
      <td className="px-4 py-3.5 font-mono text-xs whitespace-nowrap tabular-nums">
        {s.depends_on ?? 0} up · {s.used_by ?? 0} down
      </td>
      <td className="px-4 py-3.5">{state ? <Badge tone={state.tone}>{state.label}</Badge> : null}</td>
    </tr>
  );
}
