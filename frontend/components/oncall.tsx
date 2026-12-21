"use client";

// Shared on-call pieces (FR-20, FR-21): your own on-call card (also the
// responder home view, FR-56) and an incident's paging card.

import { BellRing, CalendarClock } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Alert } from "@/components/ui/field";
import { useAuth, useMe, worksIncidents } from "@/lib/auth";
import { agoText, formatDateTime, formatTimeShort, incidentRef } from "@/lib/format";
import type { IncidentPaging, PersonBrief } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

export function personName(p: PersonBrief | null | undefined): string {
  return p ? p.name : "Nobody";
}

/** "until <time>", or, for a shift cut off by the end of the four-week window
 *  (a one-person rotation, say), "for at least the next four weeks". */
export function shiftEndText(endsAt: string, now: Date = new Date()): string {
  const left = new Date(endsAt).getTime() - now.getTime();
  return left >= 27 * 24 * 3_600_000 ? "for at least the next four weeks" : `until ${formatDateTime(endsAt)}`;
}

/** "in 4 min", "in 2 h", or "now". */
export function untilText(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "";
  const minutes = Math.round((new Date(iso).getTime() - now.getTime()) / 60_000);
  if (minutes <= 0) return "now";
  if (minutes < 90) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `in ${hours} h` : `in ${Math.round(hours / 24)} days`;
}

/** "03:42" until the given time (or "00:00" once it has passed). */
export function countdown(iso: string, now: Date = new Date()): string {
  const left = Math.max(0, Math.floor((new Date(iso).getTime() - now.getTime()) / 1000));
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const sec = left % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

/** "Slack DM, Email, and SMS" from how many of each the page sent. */
export function channelsText(p: { emailed?: number; slacked?: number; texted?: number }): string {
  const parts = [p.slacked ? "Slack DM" : null, p.emailed ? "Email" : null, p.texted ? "SMS" : null].filter(
    (x): x is string => !!x,
  );
  if (parts.length < 2) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")}${parts.length > 2 ? "," : ""} and ${parts[parts.length - 1]}`;
}

function useNow(enabled: boolean, everyMs = 1000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!enabled) return;
    const id = setInterval(() => setNow(new Date()), everyMs);
    return () => clearInterval(id);
  }, [enabled, everyMs]);
  return now;
}

/** Your shift, what's paging you, and shortcuts to your work. Hidden for viewers. */
export function MyOncallCard() {
  const { api } = useAuth();
  const me = useMe();
  const responder = worksIncidents(me);
  const mine = useQuery("oncall-me", () => api.myOncall(), { intervalMs: 15_000, enabled: responder });
  const unassigned = useQuery("summary-unassigned", () => api.listIncidents({ status: "open", assigned_to: "none", limit: 200 }), {
    intervalMs: 15_000,
    enabled: responder,
  });
  const data = mine.data;
  const paged = data?.paged ?? [];
  const now = useNow(responder && paged.length > 0);
  if (!responder) return null;
  if (mine.error) return <Alert tone="danger">{mine.error}</Alert>;
  if (!data) return null;

  // The backend's window starts at its "now", which can be a moment ahead of this browser's clock.
  const current =
    data.shifts.find((s) => new Date(s.starts_at) <= now && new Date(s.ends_at) > now) ??
    data.shifts.find((s) => data.on_call_now.includes(s.schedule));
  const nextShift = data.shifts.find((s) => new Date(s.starts_at) > now);
  const unassignedCount = unassigned.data?.length;
  const shift = data.on_call_now.length ? (
    <>
      {current?.cover ? "Covering" : "On call"} for <span className="font-medium">{data.on_call_now.join(" and ")}</span>
      {current ? (
        <>
          {" · "}
          {new Date(current.ends_at).getTime() - now.getTime() >= 27 * 24 * 3_600_000
            ? "on call for at least the next four weeks"
            : `shift ends ${formatDateTime(current.ends_at)}`}
        </>
      ) : null}
    </>
  ) : nextShift ? (
    <>
      Not on call now. Next: <span className="font-medium">{nextShift.schedule}</span> from{" "}
      {formatDateTime(nextShift.starts_at)}
      {nextShift.cover ? " (cover)" : ""}
    </>
  ) : (
    "Not on call now, and no shifts in the next four weeks."
  );

  if (paged.length) {
    const p = paged[0];
    const ref = incidentRef({ id: p.incident_id, number: p.number });
    const via = channelsText(p);
    return (
      <section
        aria-label="Your on-call"
        className="flex flex-col gap-4 rounded-xl border border-red-200 bg-red-50 p-5 sm:flex-row sm:items-center dark:border-red-900 dark:bg-red-950/40"
      >
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-red-600 text-white">
          <BellRing className="size-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-semibold">
            Your on-call <span className="font-normal text-muted-foreground">· {shift}</span>
          </p>
          <p className="text-sm">
            <span className="font-mono font-semibold">{ref}</span> ({p.service_id ?? "a service"}) paged you
            {p.paged_at ? ` ${agoText(p.paged_at, now)}` : ""}
            {via ? ` via ${via}` : ""}.
            {p.next_at ? (
              <>
                {" "}
                {p.next_target ? `Escalates to ${p.next_target} in ` : "Pages again in "}
                <span className="font-mono font-semibold text-red-700 tabular-nums dark:text-red-300" aria-live="off">
                  {countdown(p.next_at, now)}
                </span>
                .
              </>
            ) : null}
            {paged.length > 1 ? ` ${paged.length - 1} more paging you.` : ""}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Link href={`/incidents/${p.incident_id}`} className={buttonVariants({ size: "lg", className: "rounded-lg" })}>
            Inspect {ref}
          </Link>
          <Link href="/alerts?assigned=none&status=open" className={buttonVariants({ variant: "outline", size: "lg", className: "rounded-lg bg-card" })}>
            Unassigned{unassignedCount !== undefined ? ` (${unassignedCount})` : ""}
          </Link>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-label="Your on-call"
      className="flex flex-col gap-3 rounded-xl border bg-card p-4 shadow-xs sm:flex-row sm:items-center"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent text-accent-foreground">
        <CalendarClock className="size-4.5" aria-hidden />
      </span>
      <p className="min-w-0 flex-1 text-sm">
        <span className="font-semibold">Your on-call</span> <span className="text-muted-foreground">· {shift}</span>
      </p>
      <nav aria-label="Your work" className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <Link href="/alerts?assigned=me" className="underline-offset-4 hover:underline">
          Assigned to me
        </Link>
        <Link href="/alerts?assigned=none&status=open" className="underline-offset-4 hover:underline">
          Unassigned{unassignedCount !== undefined ? ` (${unassignedCount})` : ""}
        </Link>
        <Link href="/alerts?review=1" className="underline-offset-4 hover:underline">
          Review queue
        </Link>
        <Link href="/oncall" className="text-muted-foreground underline-offset-4 hover:underline">
          Schedule
        </Link>
      </nav>
    </section>
  );
}

const STATUS_TEXT: Record<NonNullable<IncidentPaging["paging"]>["status"], string> = {
  active: "Paging",
  acknowledged: "Picked up",
  stopped: "Paging stopped",
  exhausted: "Nobody picked it up",
};

/** An incident's paging: who was paged and what happens next. */
export function IncidentPagingCard({ incidentId }: { incidentId: string }) {
  const { api } = useAuth();
  const q = useQuery(`paging:${incidentId}`, () => api.incidentPaging(incidentId), { intervalMs: 15_000 });
  const data = q.data;
  const p = data?.paging;
  const now = useNow(p?.status === "active" && !!p.next_at);
  if (!data || (!p && !data.pageable)) return null;
  const sent = p
    ? ([
        ["Slack", p.slacked],
        ["Email", p.emailed],
        ["SMS", p.texted],
      ] as const).filter(([, n]) => n)
    : [];
  return (
    <section aria-label="Paging and escalation" className="space-y-3 rounded-xl bg-accent/60 p-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold tracking-tight">Paging &amp; escalation</h2>
        {p ? (
          <Badge tone={p.status === "active" ? "danger" : p.status === "acknowledged" ? "success" : "neutral"}>
            {p.status === "active" ? `Step ${p.step} of ${p.steps}` : STATUS_TEXT[p.status]}
          </Badge>
        ) : null}
      </div>
      {!p ? (
        <p className="text-sm text-muted-foreground">
          Not paged. Either paging is off (Schedule page) or this incident was opened before it was turned on.
        </p>
      ) : (
        <>
          <p className="text-sm">
            {p.paged.length ? (
              <>
                Paged <span className="font-semibold">{p.paged.map(personName).join(", ")}</span>
                {p.target ? ` (${p.target})` : ""}
                {p.round ? `, reminder ${p.round}` : ""}
                {p.last_paged_at ? (
                  <>
                    {" at "}
                    <span className="font-mono text-xs" title={formatDateTime(p.last_paged_at, { seconds: true })}>
                      {formatTimeShort(p.last_paged_at)}
                    </span>
                  </>
                ) : null}
                .
              </>
            ) : p.target ? (
              <>Nobody to page for {p.target} (step {p.step} of {p.steps}), so this step was skipped.</>
            ) : (
              <>Nobody could be paged.</>
            )}
            {p.status === "active" ? " Moving it to Mitigating stops paging." : ""}
          </p>
          {p.status === "active" && p.next_at ? (
            <div className="flex items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3 text-sm">
              <span className="text-muted-foreground">
                {p.next_target ? `Next: ${p.next_target}` : "Last step: paging stops"}
              </span>
              <span
                className="font-mono font-bold text-red-700 tabular-nums dark:text-red-300"
                title={formatDateTime(p.next_at, { seconds: true })}
              >
                {countdown(p.next_at, now)}
              </span>
            </div>
          ) : null}
          {p.stopped_reason ? <p className="text-sm text-muted-foreground">{p.stopped_reason}.</p> : null}
          {sent.length ? (
            <ul className="flex flex-wrap gap-1.5" aria-label="Sent">
              {sent.map(([name, n]) => (
                <li key={name} className="rounded-full bg-card px-2.5 py-0.5 text-xs font-medium ring-1 ring-border">
                  {name} ({n})
                </li>
              ))}
            </ul>
          ) : null}
          <p className="text-xs text-muted-foreground">Policy: {p.policy ?? "deleted"} · every page is on the timeline</p>
        </>
      )}
    </section>
  );
}
