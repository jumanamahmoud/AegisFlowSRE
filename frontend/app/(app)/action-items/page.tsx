"use client";

// Every action item from every incident (FR-26), what is due first at the top.

import { useState } from "react";

import { ActionItemsTable, isOverdue } from "@/components/action-items";
import { Badge } from "@/components/ui/badge";
import { Alert, Select } from "@/components/ui/field";
import { useAuth, useMe, worksIncidents } from "@/lib/auth";
import type { ListedActionItem } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

const SHOW = { unfinished: "Not finished", mine: "Mine, not finished", done: "Done", all: "All" };
type Show = keyof typeof SHOW;

export default function ActionItemsPage() {
  const { api } = useAuth();
  const me = useMe();
  const [show, setShow] = useState<Show>("unfinished");
  const items = useQuery("action-items", () => api.listActionItems(), { intervalMs: 30_000 });
  const people = useQuery("people", () => api.listPeople());
  const wanted: Record<Show, (i: ListedActionItem) => boolean> = {
    unfinished: (i) => i.status !== "done",
    mine: (i) => i.status !== "done" && i.owner_id === me.user_id,
    done: (i) => i.status === "done",
    all: () => true,
  };
  const shown = (items.data ?? []).filter(wanted[show]);
  const late = (items.data ?? []).filter((i) => isOverdue(i)).length;
  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="flex flex-wrap items-center gap-3 text-3xl font-bold tracking-tight">
            Action items {late ? <Badge tone="danger">{late} overdue</Badge> : null}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Work that stops incidents from happening again. New ones are added on an incident, under Postmortem &amp; updates.
          </p>
        </div>
        <Select aria-label="Which action items" className="w-auto self-start sm:self-auto" value={show} onChange={(e) => setShow(e.target.value as Show)}>
          {(Object.keys(SHOW) as Show[]).map((s) => (
            <option key={s} value={s}>
              {SHOW[s]}
            </option>
          ))}
        </Select>
      </div>
      {items.error ? (
        <Alert tone="danger" title="Couldn't load the action items">
          {items.error}
        </Alert>
      ) : null}
      {!items.data ? (
        items.error ? null : (
          <p role="status" className="py-10 text-center text-sm text-muted-foreground">
            Loading…
          </p>
        )
      ) : shown.length ? (
        <div className="rounded-xl bg-card">
          <ActionItemsTable items={shown} people={people.data} canEdit={worksIncidents(me)} onChanged={() => void items.refresh()} />
        </div>
      ) : (
        <p className="rounded-xl border bg-card px-5 py-10 text-center text-sm text-muted-foreground">
          {items.data.length ? "None here." : "No action items yet."}
        </p>
      )}
    </div>
  );
}
