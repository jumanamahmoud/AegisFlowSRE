"use client";

// Shared on-call pieces (FR-20, FR-21): your own on-call card (also the
// responder home view, FR-56) and an incident's paging card.

import Link from "next/link";

import { Badge } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert } from "@/components/ui/field";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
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

/** Your shift, what's paging you, and shortcuts to your work. */
export function MyOncallCard() {
  const { api } = useAuth();
  const me = useMe();
  const responder = hasRole(me, "responder");
  const mine = useQuery("oncall-me", () => api.myOncall(), { intervalMs: 15_000, enabled: responder });
  if (!responder) return null;
  const data = mine.data;
  const nextShift = data?.shifts.find((s) => new Date(s.starts_at) > new Date());
  return (
    <Card>
      <CardHeader
        title="Your on-call"
        description="Shifts are shown in your time zone"
        action={
          <Link href="/oncall" className="text-sm underline underline-offset-4">
            On-call schedules
          </Link>
        }
      />
      <CardBody className="space-y-3 text-sm">
        {mine.error ? <Alert tone="danger">{mine.error}</Alert> : null}
        {!data ? (
          <p className="text-muted-foreground" role="status">
            Loading…
          </p>
        ) : (
          <>
            {data.on_call_now.length ? (
              <p>
                <Badge tone="warning">On call now</Badge>{" "}
                <span className="font-medium">{data.on_call_now.join(" and ")}</span>
                {(() => {
                  const current = data.shifts.find((s) => new Date(s.starts_at) <= new Date());
                  return current ? ` ${shiftEndText(current.ends_at)}` : "";
                })()}
              </p>
            ) : (
              <p className="text-muted-foreground">
                You&apos;re not on call right now.
                {nextShift
                  ? ` Next: ${nextShift.schedule} from ${formatDateTime(nextShift.starts_at)}${nextShift.cover ? " (cover)" : ""}.`
                  : " No shifts in the next four weeks."}
              </p>
            )}
            {data.paged.length ? (
              <div>
                <p className="font-medium text-destructive">Paged to you</p>
                <ul className="divide-y">
                  {data.paged.map((p) => (
                    <li key={p.incident_id} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5">
                      <Link href={`/incidents/${p.incident_id}`} className="underline underline-offset-4">
                        {p.severity ?? "Serious"} on {p.service_id ?? "a service"}
                      </Link>
                      <span className="text-xs text-muted-foreground">
                        paged {formatDateTime(p.paged_at)}
                        {p.next_at ? ` · escalates ${untilText(p.next_at)}` : ""}
                      </span>
                      {p.alert ? <span className="w-full truncate text-xs text-muted-foreground">{p.alert}</span> : null}
                    </li>
                  ))}
                </ul>
                <p className="text-xs text-muted-foreground">Pick it up on the incident page to stop the escalation.</p>
              </div>
            ) : null}
            <p className="flex flex-wrap gap-x-4 gap-y-1">
              <Link href="/alerts?assigned=me" className="underline underline-offset-4">
                Assigned to me
              </Link>
              <Link href="/alerts?assigned=none&status=open" className="underline underline-offset-4">
                Unassigned
              </Link>
              <Link href="/alerts?review=1" className="underline underline-offset-4">
                Review queue
              </Link>
            </p>
          </>
        )}
      </CardBody>
    </Card>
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
  if (!data || (!data.paging && !data.pageable)) return null;
  const p = data.paging;
  return (
    <Card>
      <CardHeader title="On-call paging" description="High and Critical incidents page whoever is on call" />
      <CardBody className="space-y-1.5 text-sm">
        {!p ? (
          <p className="text-muted-foreground">
            Not paged. Either paging is off (On-call page) or this incident was opened before it was turned on.
          </p>
        ) : (
          <>
            <p>
              <Badge tone={p.status === "active" ? "danger" : p.status === "acknowledged" ? "success" : "neutral"}>
                {STATUS_TEXT[p.status]}
              </Badge>{" "}
              {p.paged.length ? (
                <>
                  Paged <span className="font-medium">{p.paged.map(personName).join(", ")}</span> as {p.target} (step{" "}
                  {p.step} of {p.steps}
                  {p.round ? `, reminder ${p.round}` : ""}) {p.last_paged_at ? `at ${formatDateTime(p.last_paged_at)}` : ""}
                </>
              ) : p.target ? (
                <>
                  Nobody to page for {p.target} (step {p.step} of {p.steps}
                  {p.round ? `, reminder ${p.round}` : ""}), so this step was skipped.
                </>
              ) : (
                <>Nobody could be paged.</>
              )}
            </p>
            {p.status === "active" && p.next_at ? (
              <p className="text-muted-foreground">
                {p.next_target
                  ? `If nobody picks it up, ${p.next_target} is paged ${untilText(p.next_at)} (${formatDateTime(p.next_at)}).`
                  : `Last step: paging stops ${untilText(p.next_at)} if nobody picks it up.`}{" "}
                Moving it to Mitigating picks it up.
              </p>
            ) : null}
            {p.stopped_reason ? <p className="text-muted-foreground">{p.stopped_reason}.</p> : null}
            <p className="text-xs text-muted-foreground">Policy: {p.policy ?? "deleted"} · every page is on the timeline</p>
          </>
        )}
      </CardBody>
    </Card>
  );
}
