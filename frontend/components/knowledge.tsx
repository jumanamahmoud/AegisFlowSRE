"use client";

// Runbooks that fit an incident (FR-11) and past incidents like it (FR-12).
// Each says why it matched. Those the AI analysis was given carry the tag it
// cites them by (R1…, P1…), and the analysis links here (#knowledge-R1).

import { ExternalLink } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { Markdown } from "@/components/markdown";
import { CauseAndFix } from "@/components/resolution";
import { CheckList, CheckResults } from "@/components/runbook-checks";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { durationText, formatDate, humanize, incidentRef, incidentTitle } from "@/lib/format";
import type { ActionKind, IncidentKnowledge, PastIncident, Person, Runbook, RunbookMatch } from "@/lib/types";

/** The tags the AI analysis may cite. */
export function knowledgeTags(knowledge: IncidentKnowledge | undefined): string[] {
  return [...(knowledge?.runbooks ?? []), ...(knowledge?.past ?? [])].flatMap((m) => (m.tag ? [m.tag] : []));
}

function Tag({ id }: { id: string }) {
  return (
    <span
      title="Given to the AI analysis, which cites it by this tag"
      className="inline-flex h-5 shrink-0 items-center rounded bg-sky-100 px-1.5 font-mono text-[11px] font-semibold text-sky-800 dark:bg-sky-950 dark:text-sky-200"
    >
      {id}
    </span>
  );
}

/** What a runbook can recommend. */
export const ACTION_LABELS: Record<ActionKind, string> = {
  rollback: "Roll back to the version before",
  restart: "Restart the service",
};

const target =
  "scroll-mt-24 target:bg-sky-50 target:ring-2 target:ring-sky-300 dark:target:bg-sky-950/60";

/** "payment-service · Database" */
export function runbookScope(runbook: Pick<Runbook, "service_ids" | "categories">): string {
  return [
    runbook.service_ids.length ? runbook.service_ids.join(", ") : "Any service",
    runbook.categories.length ? runbook.categories.map(humanize).join(", ") : "Any problem",
  ].join(" · ");
}

/** Six months without anyone following it: it may no longer be right. */
const STALE_MS = 183 * 24 * 3_600_000;

/** Whether the steps can still be trusted, in words. */
export function runbookTested(
  runbook: Pick<Runbook, "last_tested_at" | "updated_at">,
  now: Date = new Date(),
): { text: string; tone: "success" | "warning" | "neutral" } {
  if (!runbook.last_tested_at) return { text: "Not tested yet", tone: "neutral" };
  const tested = Date.parse(runbook.last_tested_at);
  if (Date.parse(runbook.updated_at) > tested) return { text: "Changed since it was tested", tone: "warning" };
  if (now.getTime() - tested > STALE_MS) return { text: "Not tested recently", tone: "warning" };
  return { text: `Tested ${formatDate(runbook.last_tested_at)}`, tone: "success" };
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="space-y-1.5">
      <h4 className="text-xs font-semibold text-muted-foreground">{title}</h4>
      {children}
    </section>
  );
}

/** Every part of a runbook that is filled in, in the order it is needed.
 * `answered`: the checks are already shown with their answers. */
export function RunbookSections({
  runbook,
  escalation,
  answered = false,
}: {
  runbook: Runbook;
  escalation?: React.ReactNode;
  answered?: boolean;
}) {
  return (
    <div className="space-y-4">
      {runbook.triggers.length || runbook.trigger_note || runbook.failures.length ? (
        <Section title="Trigger">
          {runbook.triggers.length ? (
            <ul className="flex flex-wrap gap-1.5" aria-label="Alert names">
              {runbook.triggers.map((t) => (
                <li key={t} className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all">
                  {t}
                </li>
              ))}
            </ul>
          ) : null}
          {runbook.trigger_note ? <p className="text-sm break-words">{runbook.trigger_note}</p> : null}
          {runbook.failures.length ? (
            <p className="text-sm break-words text-muted-foreground">
              Covers: {runbook.failures.map((f) => `${f.failure} (${f.service_id})`).join("; ")}
            </p>
          ) : null}
        </Section>
      ) : null}
      {runbook.prerequisites ? (
        <Section title="Prerequisites">
          <Markdown>{runbook.prerequisites}</Markdown>
        </Section>
      ) : null}
      {runbook.checks.length && !answered ? (
        <Section title="Checks AegisFlow runs">
          <CheckList checks={runbook.checks} />
        </Section>
      ) : null}
      <Section title="Steps">
        <RunbookSteps runbook={runbook} />
      </Section>
      {runbook.actions?.length ? (
        <Section title="Recommended actions">
          <p className="text-sm">{runbook.actions.map((a) => ACTION_LABELS[a]).join(", ")}</p>
        </Section>
      ) : null}
      {runbook.rollback ? (
        <Section title="Rollback plan">
          <Markdown>{runbook.rollback}</Markdown>
        </Section>
      ) : null}
      {runbook.escalation || escalation ? (
        <Section title="Escalation path">
          {escalation}
          {runbook.escalation ? <p className="text-sm break-words whitespace-pre-line">{runbook.escalation}</p> : null}
        </Section>
      ) : null}
    </div>
  );
}

function RunbookSteps({ runbook }: { runbook: Runbook }) {
  return (
    <div className="space-y-3">
      {runbook.body ? <Markdown>{runbook.body}</Markdown> : null}
      {runbook.url ? (
        <a
          href={runbook.url}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className="inline-flex items-center gap-1 text-sm underline underline-offset-4"
        >
          Open the page it links to
          <ExternalLink className="size-3.5" aria-hidden />
        </a>
      ) : null}
    </div>
  );
}

/** One runbook; its sections fold away under the title. */
export function RunbookItem({
  runbook,
  match,
  open = false,
  badge,
  people,
}: {
  runbook: Runbook;
  match?: RunbookMatch;
  open?: boolean;
  badge?: React.ReactNode;
  people?: Person[];
}) {
  const checked = match?.checks;
  const tested = runbookTested(runbook);
  return (
    <article
      id={match?.tag ? `knowledge-${match.tag}` : undefined}
      aria-label={`${runbook.ref} ${runbook.title}`}
      className={`rounded-lg border bg-card p-4 ${target}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-1.5 font-mono text-xs break-words text-muted-foreground">
            {match?.tag ? <Tag id={match.tag} /> : null}
            {runbook.ref} · {runbookScope(runbook)}
          </p>
          <h3 className="mt-0.5 font-semibold">
            <Link href={`/runbooks/${runbook.id}`} className="hover:underline">
              {runbook.title}
            </Link>
          </h3>
        </div>
        <span className="flex flex-wrap gap-1.5">
          {runbook.archived_at ? <Badge>Archived</Badge> : badge}
          <Badge tone={tested.tone}>{tested.text}</Badge>
        </span>
      </div>
      {match?.reasons.length ? (
        <p className="mt-1 text-xs text-muted-foreground">{match.reasons.join(" · ")}</p>
      ) : null}
      {checked ? (
        <CheckResults checked={checked} nameOf={(email) => people?.find((p) => p.email === email)?.display_name || email} />
      ) : null}
      <details className="mt-2" open={open}>
        <summary className="cursor-pointer text-sm font-medium text-muted-foreground hover:text-foreground">
          Trigger, steps and rollback
        </summary>
        <div className="mt-2">
          <RunbookSections runbook={runbook} answered={!!checked && !checked.outdated} />
        </div>
      </details>
    </article>
  );
}

export function PastIncidentItem({ past, people }: { past: PastIncident; people?: Person[] }) {
  const who = people?.find((p) => p.email === past.worked_on_by)?.display_name || past.worked_on_by;
  const took = past.minutes_to_fix === null ? null : `Fixed in ${durationText(past.minutes_to_fix)}`;
  return (
    <article
      id={past.tag ? `knowledge-${past.tag}` : undefined}
      aria-label={`${incidentRef(past)} ${incidentTitle(past)}`}
      className={`space-y-2 rounded-lg border bg-card p-4 ${target}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
          {past.tag ? <Tag id={past.tag} /> : null}
          {incidentRef(past)} · {formatDate(past.created_at)}
        </span>
        <Badge tone={past.strength === "strong" ? "success" : "info"}>
          {past.strength === "strong" ? "Strong match" : "Partial match"}
        </Badge>
      </div>
      <h3 className="text-sm font-semibold break-words">
        <Link href={`/incidents/${past.id}`} className="hover:underline">
          {incidentTitle(past)}
        </Link>
      </h3>
      <p className="text-xs break-words text-muted-foreground">
        {[past.service_id, took && who ? `${took} by ${who}` : (took ?? who)].filter(Boolean).join(" · ")}
      </p>
      {past.root_cause && past.fix ? (
        <CauseAndFix cause={past.root_cause} fix={past.fix} />
      ) : (
        <p className="text-sm text-muted-foreground">Nobody wrote down what fixed it.</p>
      )}
      <p className="text-xs text-muted-foreground">{past.reasons.join(" · ")}</p>
    </article>
  );
}

export function PastIncidentList({ past, people }: { past: PastIncident[]; people?: Person[] }) {
  if (!past.length)
    return (
      <p className="text-sm text-muted-foreground">
        No finished incident looks like this one yet. Once one is closed with its cause and fix, it shows up here.
      </p>
    );
  return (
    <div className="space-y-3">
      {past.map((p) => (
        <PastIncidentItem key={p.id} past={p} people={people} />
      ))}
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

export function RunbooksCard({
  knowledge,
  error,
  canWrite,
  people,
  checkIncidentId,
  onChecked,
}: {
  knowledge: IncidentKnowledge | undefined;
  error: string | null;
  canWrite: boolean;
  people?: Person[];
  /** Given when this person may run the checks. */
  checkIncidentId?: string;
  onChecked?: () => void;
}) {
  const { api } = useAuth();
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const withChecks = knowledge?.runbooks.filter((m) => m.runbook.checks.length) ?? [];

  async function check(id: string) {
    setChecking(true);
    setCheckError(null);
    try {
      await api.checkRunbooks(id);
      onChecked?.();
    } catch (err) {
      setCheckError(err instanceof ApiError ? err.detail : "Couldn't run the checks.");
    } finally {
      setChecking(false);
    }
  }

  return (
    <Card aria-label="Runbooks">
      <CardHeader
        title="Runbooks"
        description="Guides that fit this service and type of problem"
        action={
          checkIncidentId && withChecks.length ? (
            <Button size="sm" variant="outline" disabled={checking} onClick={() => void check(checkIncidentId)}>
              {checking ? "Checking…" : withChecks.some((m) => m.checks) ? "Check again" : "Run the checks"}
            </Button>
          ) : null
        }
      />
      <CardBody className="space-y-3">
        {checkError ? (
          <Alert tone="danger" title="Couldn't run the checks">
            {checkError}
          </Alert>
        ) : null}
        {error ? (
          <Alert tone="danger" title="Couldn't look for runbooks">
            {error}
          </Alert>
        ) : !knowledge ? (
          <Loading />
        ) : knowledge.runbooks.length ? (
          knowledge.runbooks.map((m, i) => <RunbookItem key={m.runbook.id} runbook={m.runbook} match={m} open={i === 0} people={people} />)
        ) : (
          <p className="text-sm text-muted-foreground">
            No runbook fits this incident.{" "}
            <Link href={canWrite ? "/runbooks/new" : "/runbooks"} className="underline underline-offset-4">
              {canWrite ? "Write one" : "See all runbooks"}
            </Link>
          </p>
        )}
      </CardBody>
    </Card>
  );
}

export function PastIncidentsCard({
  knowledge,
  error,
  people,
}: {
  knowledge: IncidentKnowledge | undefined;
  error: string | null;
  people?: Person[];
}) {
  return (
    <Card aria-label="Similar past incidents">
      <CardHeader title="Similar past incidents" description="What caused them and what fixed them" />
      <CardBody>
        {error ? (
          <Alert tone="danger" title="Couldn't look for past incidents">
            {error}
          </Alert>
        ) : !knowledge ? (
          <Loading />
        ) : (
          <PastIncidentList past={knowledge.past} people={people} />
        )}
      </CardBody>
    </Card>
  );
}
