"use client";

// The steps that turn a system profile into triage questions: upload the
// profile, draft questions from it (with the AI or by hand), then test and go
// live. Each step explains itself and unlocks only after the one before.

import { cn } from "cn";
import { Check, Lock, PenLine, Sparkles } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { SOURCE_LABELS, levelName } from "@/components/calibration-views";
import { ProblemAlert, QuestionSetBadge } from "@/components/question-sets";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { calibrationText, versionLabel } from "@/lib/questions";
import type { AlertSource, DraftResult, QuestionSetSummary } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

export type StepState = "done" | "current" | "locked";

/** One numbered step: what it does is always shown; its controls only once it is unlocked. */
export function SetupStep({
  n,
  title,
  state,
  explanation,
  locked,
  children,
}: {
  n: number;
  title: string;
  state: StepState;
  explanation: React.ReactNode;
  /** Why the step can't be used yet. */
  locked?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <li className="relative flex gap-4" aria-current={state === "current" ? "step" : undefined}>
      <div className="flex flex-col items-center">
        <span
          className={cn(
            "flex size-8 shrink-0 items-center justify-center rounded-full border text-sm font-semibold",
            state === "done" && "border-emerald-600 bg-emerald-600 text-white",
            state === "current" && "border-foreground bg-foreground text-background",
            state === "locked" && "border-border bg-muted text-muted-foreground",
          )}
          aria-hidden
        >
          {state === "done" ? <Check className="size-4" /> : state === "locked" ? <Lock className="size-3.5" /> : n}
        </span>
        <span className="mt-1 w-px flex-1 bg-border" aria-hidden />
      </div>
      <section className="min-w-0 flex-1 pb-8" aria-labelledby={`step-${n}`}>
        <h2 id={`step-${n}`} className={cn("text-lg font-semibold", state === "locked" && "text-muted-foreground")}>
          <span className="sr-only">Step {n}: </span>
          {title}
          <span className="sr-only">
            {state === "done" ? " (done)" : state === "locked" ? " (not available yet)" : " (current step)"}
          </span>
        </h2>
        <div className="mt-1 max-w-3xl space-y-1 text-sm text-muted-foreground">{explanation}</div>
        <div className="mt-4 space-y-4">
          {state === "locked" ? (
            <p className="flex items-center gap-2 rounded-lg border border-dashed px-4 py-3 text-sm text-muted-foreground">
              <Lock className="size-4 shrink-0" aria-hidden />
              {locked}
            </p>
          ) : (
            children
          )}
        </div>
      </section>
    </li>
  );
}

/** A choice inside a step, with its own explanation next to its button. */
function Option({
  icon,
  title,
  points,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  points: React.ReactNode[];
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col rounded-xl border bg-card p-4">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        {icon}
        {title}
      </h3>
      <ul className="mt-2 flex-1 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
        {points.map((p, i) => (
          <li key={i}>{p}</li>
        ))}
      </ul>
      <div className="mt-4">{children}</div>
    </div>
  );
}

/** Where "Write it yourself" goes: the editor, starting from the wording in use, tied to this profile. */
export function writeYourselfHref(profileId: string, activeVersion: number): string {
  return `/triage/questions/new?from=${activeVersion}&profile=${encodeURIComponent(profileId)}`;
}

/** Step 2's two ways to get a draft. */
export function DraftOptions({
  profileId,
  activeVersion,
  onDrafted,
}: {
  profileId: string;
  activeVersion: number;
  onDrafted: (draft: DraftResult) => void;
}) {
  const { api } = useAuth();
  const [drafting, setDrafting] = useState(false);
  const [problem, setProblem] = useState<{
    title: string;
    message: string;
    errors: string[];
  } | null>(null);

  async function draft() {
    setDrafting(true);
    setProblem(null);
    try {
      onDrafted(await api.draftQuestionSet(profileId));
    } catch (err) {
      setProblem(
        err instanceof ApiError
          ? {
              title: "No draft was made",
              message: err.detail,
              errors: err.errors,
            }
          : {
              title: "No draft was made",
              message: "Something went wrong. Please try again.",
              errors: [],
            },
      );
    } finally {
      setDrafting(false);
    }
  }

  return (
    <>
      <div className="grid gap-4 md:grid-cols-2">
        <Option
          icon={<Sparkles className="size-4" aria-hidden />}
          title="Draft with AI"
          points={[
            "The AI reads this profile and its notes, and rewrites the category question with your own services, dependencies and failure modes as examples.",
            "The severity levels are the standard rubric: fixed wording written by AegisFlow, the same for every system, which the test alerts are labelled by. The AI doesn't touch them.",
            `The escalation question stays as it is in ${versionLabel(activeVersion).toLowerCase()}.`,
            "It takes up to a minute and makes a draft. Nothing changes in triage until the draft is tested and activated.",
            "You review it: open the draft and edit any wording by hand, before calibration or after it (an edit after calibration means calibrating again). The page marks which questions the AI wrote and which a person changed.",
          ]}
        >
          <Button disabled={drafting} onClick={() => void draft()}>
            <Sparkles aria-hidden />
            {drafting ? "Drafting…" : "Draft with AI"}
          </Button>
        </Option>
        <Option
          icon={<PenLine className="size-4" aria-hidden />}
          title="Write it yourself"
          points={[
            `Opens the editor with the wording in use now (${versionLabel(activeVersion).toLowerCase()}), so you change only what you want.`,
            "Every question can be edited: category, severity levels and escalation.",
            "The draft is tied to this profile, so it is tested on alerts made from your system.",
            "Nothing changes in triage until the draft is tested and activated.",
          ]}
        >
          <Link href={writeYourselfHref(profileId, activeVersion)} className={buttonVariants({ variant: "outline" })}>
            <PenLine aria-hidden />
            Write it yourself
          </Link>
        </Option>
      </div>
      {problem ? <ProblemAlert {...problem} /> : null}
    </>
  );
}

/** Versions tied to a profile, newest first, without rejected ones. */
export function versionsFor(versions: QuestionSetSummary[] | undefined, profileId: string | null) {
  return (versions ?? []).filter((v) => profileId && v.profile_id === profileId && v.status !== "rejected");
}

/** Step 3: what calibration, approval and activation do, and the drafts to open. */
export function GoLiveExplanation() {
  return (
    <>
      <p>
        Open a draft and run its calibration. Every test alert made from this profile is rated twice by Jev: once with
        the draft and once with the wording in use. The draft passes only if no serious alert is missed, unclear alerts
        still go to a person, categories are no worse, and no High or Critical alert is rated lower than before.
      </p>
      <p>
        After it passes, approve it, then activate it. New alerts are triaged with it straight away, and you can roll
        back at any time.
      </p>
      <p>
        You can edit a draft&apos;s wording at any point until it goes live: before calibration, or after it if the
        result shows something to fix (it is then calibrated again). A version that has been live is kept as it was;
        edit a copy instead.
      </p>
    </>
  );
}

export function ProfileVersions({ versions, highlight }: { versions: QuestionSetSummary[]; highlight?: number }) {
  return (
    <ul className="divide-y rounded-xl border bg-card text-sm">
      {versions.map((v) => (
        <li
          key={v.version}
          className={cn(
            "flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3",
            v.version === highlight && "bg-muted/60",
          )}
        >
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{versionLabel(v.version)}</span>
            <QuestionSetBadge status={v.status} active={v.active} />
            <span className="text-xs text-muted-foreground">
              {v.drafted_by_model ? (v.edited_by ? "AI draft, edited by hand" : "AI draft") : "written by hand"} ·{" "}
              {calibrationText(v)}
            </span>
          </span>
          <span className="flex items-center gap-2">
            {v.editable ? (
              <Link
                href={`/triage/questions/${v.version}/edit`}
                className={buttonVariants({ size: "sm", variant: "outline" })}
              >
                Edit
              </Link>
            ) : null}
            <Link
            href={`/triage/questions/${v.version}`}
            className={buttonVariants({
              size: "sm",
              variant: v.version === highlight ? "default" : "outline",
            })}
          >
              {v.active ? "View" : v.status === "draft" && !v.calibration?.status ? "Calibrate" : "Open"}
            </Link>
          </span>
        </li>
      ))}
    </ul>
  );
}

// --- test alerts made from a profile ------------------------------------------------

const SOURCE_ORDER: AlertSource[] = ["derived", "rubric", "profile", "standard", "override"];
const SOURCE_HELP: Record<AlertSource, string> = {
  derived: "made from your services: one per known failure mode and dependency, outages and harmless faults",
  rubric: "on the boundaries between severity levels, labelled by the standard rubric",
  profile: "the sample alerts written in your profile",
  standard: "AegisFlow's standard alerts that fit your services",
  override: "added or relabelled by a person",
};

/** The labelled alerts calibration tests a version tied to this profile on. */
export function TestAlertsPreview({ profileId }: { profileId: string }) {
  const { api } = useAuth();
  const set = useQuery(`profile-test-alerts:${profileId}`, () => api.getProfileTestAlerts(profileId));
  const data = set.data;
  if (set.error) {
    return (
      <Alert tone="danger" title="Couldn't load the test alerts">
        {set.error}
      </Alert>
    );
  }
  if (!data) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        Loading test alerts…
      </p>
    );
  }
  return (
    <div className="space-y-3">
      <p className="text-sm">{data.summary}</p>
      {SOURCE_ORDER.filter((src) => data.alerts.some((a) => a.source === src)).map((src) => {
        const alerts = data.alerts.filter((a) => a.source === src);
        return (
          <details key={src} className="rounded-lg border px-4 py-2 text-sm">
            <summary className="cursor-pointer">
              <span className="font-medium">{SOURCE_LABELS[src]}</span> ({alerts.length}):{" "}
              <span className="text-muted-foreground">{SOURCE_HELP[src]}</span>
            </summary>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-2xl text-left text-xs">
                <thead className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  <tr className="border-b">
                    <th className="py-2 pr-3 font-medium">Alert</th>
                    <th className="py-2 pr-3 font-medium">Expected</th>
                    <th className="py-2 font-medium">Why that label</th>
                  </tr>
                </thead>
                <tbody className="divide-y align-top">
                  {alerts.map((a) => (
                    <tr key={a.id}>
                      <td className="py-2 pr-3">
                        <span className="font-mono">{a.service_id}</span>
                        <span className="block max-w-md break-words text-muted-foreground">{a.alert}</span>
                        {a.warnings?.length ? (
                          <span className="mt-1 block text-amber-800 dark:text-amber-200">{a.warnings.join("; ")}</span>
                        ) : null}
                      </td>
                      <td className="py-2 pr-3 whitespace-nowrap">
                        <Badge>{a.expected_category}</Badge> <Badge>{levelName(a.expected_severity)}</Badge>
                      </td>
                      <td className="py-2 break-words text-muted-foreground">
                        {a.label_basis ?? (a.source === "profile" ? "labelled in the profile" : "—")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        );
      })}
      {data.excluded.length ? (
        <details className="rounded-lg border px-4 py-2 text-sm">
          <summary className="cursor-pointer">
            <span className="font-medium">Left out</span> ({data.excluded.length}):{" "}
            <span className="text-muted-foreground">alerts that don&apos;t fit this profile, and why</span>
          </summary>
          <ul className="mt-2 space-y-1 text-xs">
            {data.excluded.map((e) => (
              <li key={e.id}>
                <span className="font-mono">{e.service_id ?? e.id}</span>: {e.reasons.join("; ")}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
