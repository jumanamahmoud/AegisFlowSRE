"use client";

// System health indicator (FR-33): is AegisFlow itself working, i.e. can the
// backend reach its database and the service map? Checked every 30 seconds.
// This says nothing about the monitored services: their problems are the
// incidents, counted by <IncidentSummary>.

import { cn } from "cn";
import Link from "next/link";

import { useAuth } from "@/lib/auth";
import type { Health, StatusSummary } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

export type HealthLevel = "checking" | "ok" | "degraded" | "down";

export function summarizeHealth(
  health: Health | undefined,
  error: string | null,
): { level: HealthLevel; label: string; detail: string } {
  if (error) {
    return { level: "down", label: "Backend unreachable", detail: "The dashboard can't reach the AegisFlow backend." };
  }
  if (!health) return { level: "checking", label: "Checking…", detail: "Checking system health." };
  const db = health.supabase.healthy;
  const map = health.neo4j.healthy;
  if (db && map) {
    return {
      level: "ok",
      label: "Connected",
      detail:
        "AegisFlow is working: its database and service map are reachable. This doesn't describe your services; see the incident count.",
    };
  }
  if (!db && !map) {
    return { level: "down", label: "Database and service map down", detail: "Database: unreachable. Service map: unreachable." };
  }
  if (!db) {
    return {
      level: "down",
      label: "Database unreachable",
      detail: "Database: unreachable, so incidents can't be saved or loaded. Service map: reachable.",
    };
  }
  return {
    level: "degraded",
    label: "Service map unreachable",
    detail: "Database: reachable. Service map: unreachable, so alerts are not grouped and analyses have less context.",
  };
}

const PILL: Record<HealthLevel, string> = {
  checking: "border-border bg-muted text-muted-foreground",
  ok: "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-200",
  degraded: "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200",
  down: "border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950/60 dark:text-red-200",
};

const DOT: Record<HealthLevel, string> = {
  checking: "bg-muted-foreground/40",
  ok: "bg-emerald-500",
  degraded: "bg-amber-500",
  down: "bg-red-500",
};

export function HealthIndicator() {
  const { api } = useAuth();
  const { data, error } = useQuery("health", () => api.health(), { intervalMs: 30_000 });
  const { level, label, detail } = summarizeHealth(data, error);

  return (
    <div
      className={cn("inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-xs whitespace-nowrap", PILL[level])}
      title={detail}
      role="status"
      aria-label={`AegisFlow health: ${label}. ${detail}`}
    >
      <span className="relative flex size-2">
        {level !== "ok" && level !== "checking" ? (
          <span className={cn("absolute inline-flex size-full animate-ping rounded-full opacity-60", DOT[level])} />
        ) : null}
        <span className={cn("relative inline-flex size-2 rounded-full", DOT[level])} />
      </span>
      <span className="hidden font-medium md:inline">{label}</span>
    </div>
  );
}

export function summarizeIncidents(summary: StatusSummary | undefined): {
  level: HealthLevel;
  label: string;
  detail: string;
} {
  if (!summary) return { level: "checking", label: "Incidents…", detail: "Counting incidents." };
  const { open, mitigating, resolved } = summary;
  const inReview = resolved ? ` ${resolved} in review.` : "";
  if (open > 0) {
    return {
      level: "down",
      label: `${open + mitigating} active incident${open + mitigating === 1 ? "" : "s"}`,
      detail: `${open} open (nobody working on ${open === 1 ? "it" : "them"} yet), ${mitigating} being mitigated.${inReview}`,
    };
  }
  if (mitigating > 0) {
    return {
      level: "degraded",
      label: `${mitigating} being mitigated`,
      detail: `No open incidents. ${mitigating} being mitigated.${inReview}`,
    };
  }
  return { level: "ok", label: "No active incidents", detail: `No open or mitigating incidents.${inReview}` };
}

export function IncidentSummary() {
  const { api } = useAuth();
  const { data } = useQuery("incident-summary", () => api.summary(), { intervalMs: 15_000 });
  const { level, label, detail } = summarizeIncidents(data);

  return (
    <Link
      href="/alerts"
      className="inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-xs whitespace-nowrap hover:bg-muted"
      title={detail}
      aria-label={`${label}. ${detail}`}
    >
      <span className={cn("inline-flex size-2 rounded-full", DOT[level])} />
      <span className="font-medium">{label}</span>
    </Link>
  );
}
