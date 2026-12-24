"use client";

// Runbooks and similar past incidents (FR-11, FR-12). Choose an unfinished
// incident: the runbooks that fit it come first on the left, and past
// incidents like it are on the right. Responders and administrators write the runbooks.

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";

import { PastIncidentList, RunbookItem } from "@/components/knowledge";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Alert, Field, Input, Select } from "@/components/ui/field";
import { hasRole, useAuth, useMe, writesRunbooks } from "@/lib/auth";
import { humanize, incidentRef, incidentTitle, searchKey } from "@/lib/format";
import { CATEGORIES } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

export default function RunbooksPage() {
  return (
    <Suspense>
      <Runbooks />
    </Suspense>
  );
}

function Runbooks() {
  const { api } = useAuth();
  const me = useMe();
  const router = useRouter();
  const asked = useSearchParams().get("incident");
  const isAdmin = hasRole(me, "admin");
  const canWrite = writesRunbooks(me);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [archived, setArchived] = useState(false);

  const runbooks = useQuery(`runbooks:${archived}`, () => api.listRunbooks(archived));
  const people = useQuery("people", () => api.listPeople());
  const unfinished = useQuery("runbooks:unfinished", async () => {
    const lists = await Promise.all(
      (["open", "mitigating", "acknowledged", "resolved"] as const).map((status) =>
        api.listIncidents({ status, limit: 50 }),
      ),
    );
    return lists.flat().sort((a, b) => b.created_at.localeCompare(a.created_at));
  });
  const listed = unfinished.data ?? [];
  const selected = asked ?? listed[0]?.id ?? "";
  // A link can name an incident that isn't in the list, such as a closed one.
  const missing = !!asked && !!unfinished.data && !listed.some((i) => i.id === asked);
  const other = useQuery(`incident:${asked}`, () => api.getIncident(asked!), { enabled: missing });
  const options = other.data ? [other.data, ...listed] : listed;
  const incident = options.find((i) => i.id === selected);
  const knowledge = useQuery(`knowledge:${selected}`, () => api.incidentKnowledge(selected), { enabled: !!selected });

  const q = searchKey(search);
  const shown = (runbooks.data ?? []).filter(
    (r) =>
      (!category || !r.categories.length || r.categories.includes(category)) &&
      (!q || searchKey([r.ref, r.title, ...r.service_ids, ...r.triggers, r.trigger_note, r.prerequisites, r.body, r.rollback].join(" ")).includes(q)),
  );
  const matches = new Map((knowledge.data?.runbooks ?? []).map((m) => [m.runbook.id, m]));
  const rank = [...matches.keys()];
  const fitting = shown.filter((r) => matches.has(r.id)).sort((a, b) => rank.indexOf(a.id) - rank.indexOf(b.id));
  const rest = shown.filter((r) => !matches.has(r.id));

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Runbooks &amp; similar incidents</h1>
          <p className="mt-1 text-sm text-pretty text-muted-foreground">
            Step-by-step guides for known problems, and how incidents like the one you choose were fixed before.
          </p>
        </div>
        {canWrite ? (
          <Link href="/runbooks/new" className={buttonVariants({ size: "lg", className: "self-start px-4" })}>
            New runbook
          </Link>
        ) : null}
      </div>

      <div className="max-w-2xl">
        <Field label="Find what fits this incident" htmlFor="rb-incident">
          <Select
            id="rb-incident"
            value={selected}
            disabled={!options.length}
            onChange={(e) => router.replace(`/runbooks?incident=${encodeURIComponent(e.target.value)}`, { scroll: false })}
          >
            {!options.length ? (
              <option value="">{unfinished.data ? "No unfinished incidents" : "Loading incidents…"}</option>
            ) : null}
            {options.map((i) => (
              <option key={i.id} value={i.id}>
                {incidentRef(i)} · {incidentTitle(i)} ({i.service_id})
              </option>
            ))}
          </Select>
        </Field>
        {unfinished.error || other.error ? (
          <p role="alert" className="mt-1 text-xs text-destructive">
            {unfinished.error ?? other.error}
          </p>
        ) : null}
      </div>

      <div className="grid items-start gap-6 lg:grid-cols-12">
        <section aria-label="Runbooks" className="min-w-0 space-y-4 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-semibold tracking-tight">Runbooks</h2>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="search"
                aria-label="Search runbooks"
                placeholder="Search"
                className="w-40"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <Select
                aria-label="Type of problem"
                className="w-auto"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
              >
                <option value="">Any problem</option>
                {CATEGORIES.filter((c) => c !== "unknown").map((c) => (
                  <option key={c} value={c}>
                    {humanize(c)}
                  </option>
                ))}
              </Select>
              {isAdmin ? (
                <label className="flex items-center gap-1.5 text-sm">
                  <input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} />
                  Archived too
                </label>
              ) : null}
            </div>
          </div>
          {runbooks.error ? (
            <Alert tone="danger" title="Couldn't load the runbooks">
              {runbooks.error}
            </Alert>
          ) : !runbooks.data ? (
            <Loading />
          ) : !runbooks.data.length ? (
            <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
              No runbooks yet.{" "}
              {canWrite ? "Write the first one for a problem you have already solved." : "Responders and administrators write them."}
            </p>
          ) : !shown.length ? (
            <p className="text-sm text-muted-foreground">No runbook matches your search.</p>
          ) : (
            <>
              {fitting.map((r, i) => (
                <RunbookItem
                  key={`${selected}:${r.id}`}
                  runbook={r}
                  match={matches.get(r.id)}
                  open={i === 0}
                  people={people.data}
                  badge={incident ? <Badge tone="success">Fits {incidentRef(incident)}</Badge> : null}
                />
              ))}
              {fitting.length && rest.length ? (
                <h3 className="pt-2 text-sm font-semibold text-muted-foreground">Other runbooks</h3>
              ) : null}
              {rest.map((r) => (
                <RunbookItem key={r.id} runbook={r} />
              ))}
            </>
          )}
        </section>

        <section aria-label="Similar past incidents" className="min-w-0 space-y-4 lg:col-span-5">
          <h2 className="flex min-h-9 items-center text-lg font-semibold tracking-tight">Similar past incidents</h2>
          {knowledge.error ? (
            <Alert tone="danger" title="Couldn't look for past incidents">
              {knowledge.error}
            </Alert>
          ) : !selected && unfinished.data ? (
            <p className="text-sm text-muted-foreground">There is no unfinished incident to compare with.</p>
          ) : !knowledge.data ? (
            <Loading />
          ) : (
            <PastIncidentList past={knowledge.data.past} people={people.data} />
          )}
        </section>
      </div>
    </div>
  );
}

function Loading() {
  return (
    <p className="text-sm text-muted-foreground" role="status">
      Loading…
    </p>
  );
}
