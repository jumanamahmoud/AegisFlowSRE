"use client";

import { cn } from "cn";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";

import { RunHistory } from "@/components/calibration-history";
import { FailureExplanation, FinalReview, GateResults, ProcessView } from "@/components/calibration-views";
import { ProblemAlert, QuestionSetBadge, RollbackButton, WordingDiff } from "@/components/question-sets";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import {
  FIELD_GROUPS,
  calibrationRunning,
  gatePassed,
  originText,
  toWording,
  versionLabel,
  wordingSourceText,
} from "@/lib/questions";
import type { Tone } from "@/lib/format";
import type { AlertOverride, QuestionSetDetail, QuestionSetList, WordingSource } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

export default function QuestionSetPage() {
  const { version } = useParams<{ version: string }>();
  if (!/^\d+$/.test(version)) {
    return (
      <div className="space-y-4">
        <BackLink />
        <Alert tone="danger" title="There is no such version" />
      </div>
    );
  }
  return <QuestionSetView key={version} version={Number(version)} />;
}

function BackLink() {
  return (
    <Link
      href="/triage/questions"
      className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
    >
      <ArrowLeft className="size-4" aria-hidden />
      All versions
    </Link>
  );
}

function QuestionSetView({ version }: { version: number }) {
  const { api } = useAuth();
  const me = useMe();
  const admin = hasRole(me, "admin");
  const set = useQuery(`question-set:${version}`, () => api.getQuestionSet(version), {
    intervalMs: (d) => (d && calibrationRunning(d) ? 3_000 : null),
  });
  const list = useQuery("question-sets", () => api.listQuestionSets());
  const data = set.data;

  async function refresh() {
    await Promise.all([set.refresh(), list.refresh()]);
  }

  return (
    <div className="space-y-5">
      <BackLink />
      {!data ? (
        set.error ? (
          <Alert tone="danger" title="Couldn't load this version">
            {set.error}
          </Alert>
        ) : (
          <p className="py-10 text-center text-sm text-muted-foreground" role="status">
            Loading version…
          </p>
        )
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h1 className="flex flex-wrap items-center gap-2 text-2xl font-semibold tracking-tight">
                {versionLabel(version)}
                <QuestionSetBadge status={data.status} active={data.active} />
              </h1>
              {data.rationale ? <p className="text-sm break-words text-muted-foreground">{data.rationale}</p> : null}
              {data.created_at ? (
                <p className="text-xs text-muted-foreground">
                  {formatDateTime(data.created_at)} · {data.created_by} · {originText(data)}
                  {data.drafted_by_model ? ` (${data.drafted_by_model})` : ""}
                  {data.edited_by ? ` · edited by ${data.edited_by}, ${formatDateTime(data.edited_at)}` : ""}
                  {data.approved_by ? ` · approved by ${data.approved_by}` : ""}
                </p>
              ) : null}
            </div>
            {admin ? (
              <div className="flex flex-wrap items-start gap-2">
                {data.active ? <RollbackButton activeVersion={version} onDone={() => void refresh()} /> : null}
                {data.profile_id ? (
                  <Link
                    href={`/triage/profiles/${data.profile_id}`}
                    className={cn(buttonVariants({ variant: "outline" }))}
                  >
                    Its system profile
                  </Link>
                ) : null}
                {data.editable ? (
                  <Link href={`/triage/questions/${version}/edit`} className={cn(buttonVariants())}>
                    Edit wording
                  </Link>
                ) : null}
                <Link
                  href={`/triage/questions/new?from=${version}`}
                  className={cn(buttonVariants({ variant: "outline" }))}
                >
                  {version !== 0 && !data.editable && data.status !== "draft" && data.status !== "approved"
                    ? "Edit a copy"
                    : "New version from this"}
                </Link>
              </div>
            ) : null}
          </div>

          {set.error ? <Alert tone="warning">Live refresh paused: {set.error}</Alert> : null}
          {data.warnings.length ? (
            <Alert tone="warning" title="Check this wording">
              <ul className="list-disc pl-5">
                {data.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </Alert>
          ) : null}

          {version !== 0 ? <CalibrationSection set={data} list={list.data} admin={admin} onChanged={refresh} /> : null}
          <DiffCard set={data} activeVersion={list.data?.active_version} />
          <WordingCard set={data} />
        </>
      )}
    </div>
  );
}

// --- calibration, approval, activation -----------------------------------------

type Action = "calibrate" | "approve" | "reject" | "activate";

const CONFIRM: Record<
  Action,
  {
    title: string;
    label: string;
    destructive?: boolean;
    body: (v: number) => string;
  }
> = {
  calibrate: {
    title: "Run the calibration?",
    label: "Run calibration",
    body: () =>
      "Every test alert is sent to Jev twice, once with this wording and once with the active one. A version tied to a system profile is tested on alerts that match that profile. It takes a few minutes and uses Jev quota.",
  },
  approve: {
    title: "Approve this version?",
    label: "Approve",
    body: () => "It passed calibration. Approving doesn't change triage yet; activating does.",
  },
  reject: {
    title: "Reject this version?",
    label: "Reject",
    destructive: true,
    body: () => "A rejected version is kept for the record but can't be used.",
  },
  activate: {
    title: "Activate this version?",
    label: "Activate",
    body: (v) => `New alerts are triaged with version ${v} straight away. You can roll back to the built-in at any time.`,
  },
};

function CalibrationSection({
  set,
  list,
  admin,
  onChanged,
}: {
  set: QuestionSetDetail;
  list: QuestionSetList | undefined;
  admin: boolean;
  onChanged: () => Promise<void>;
}) {
  const { api } = useAuth();
  const [confirming, setConfirming] = useState<Action | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [problem, setProblem] = useState<{
    message: string;
    errors: string[];
  } | null>(null);
  // Alert changes to send with the next calibration (from the failure explanation).
  const [overrides, setOverrides] = useState<AlertOverride[] | null>(null);

  const cal = set.calibration_details ?? null;
  const running = calibrationRunning(set);
  const activeVersion = list?.active_version;
  const canCalibrate = !running && !set.active && ["draft", "approved", "retired"].includes(set.status);
  const passed = activeVersion !== undefined && gatePassed(set, activeVersion);
  const outdated =
    cal?.status === "completed" && activeVersion !== undefined && !set.active && cal.baseline_version !== activeVersion;
  const gateFailed = cal?.status === "completed" && cal.gate?.passed === false && !running;

  const runActions: Action[] = [];
  if (canCalibrate) runActions.push("calibrate");
  if ((set.status === "draft" || set.status === "approved") && !running) runActions.push("reject");
  const finalActions: Action[] = [];
  if (set.status === "draft" && passed && !running) finalActions.push("approve");
  if ((set.status === "approved" || set.status === "retired") && !running) finalActions.push("activate");
  const showFinal = finalActions.length > 0;
  // Made from a profile that's no longer the current one (the service map has moved on).
  const olderProfile = set.profile_is_current === false;

  async function run(action: Action) {
    setConfirming(null);
    setBusy(action);
    setProblem(null);
    try {
      if (action === "calibrate") {
        // Changes to the test alerts are kept from one run to the next.
        const sent = overrides ?? cal?.alert_overrides ?? [];
        if (sent.length) await api.calibrateQuestionSet(set.version, { alert_overrides: sent });
        else await api.calibrateQuestionSet(set.version);
        setOverrides(null);
      } else if (action === "approve") await api.approveQuestionSet(set.version);
      else if (action === "reject") await api.rejectQuestionSet(set.version);
      else await api.activateQuestionSet(set.version);
    } catch (err) {
      setProblem(
        err instanceof ApiError
          ? { message: err.detail, errors: err.errors }
          : { message: "Something went wrong. Please try again.", errors: [] },
      );
    } finally {
      setBusy(null);
      await onChanged();
    }
  }

  const button = (a: Action) => (
    <Button
      key={a}
      variant={a === "reject" ? "destructive" : a === "calibrate" && cal?.status ? "outline" : "default"}
      disabled={busy !== null}
      onClick={() => setConfirming(a)}
    >
      {busy === a ? "Working…" : a === "calibrate" && cal?.status ? "Run again" : CONFIRM[a].label}
    </Button>
  );

  return (
    <>
      <Card>
        <CardHeader
          title="Calibration"
          description="The gate: no serious alert skips the AI, unknown alerts still go to review, and categories are no worse"
        />
        <CardBody className="space-y-4">
          {problem ? <ProblemAlert title="That didn't work" {...problem} /> : null}
          {!cal?.status ? <p className="text-sm text-muted-foreground">Not calibrated yet.</p> : null}
          <ProcessView set={set} />
          {running ? <p className="text-xs text-muted-foreground">The page updates by itself.</p> : null}
          {outdated ? (
            <Alert tone="warning">
              It was compared with version {cal?.baseline_version}, but version {activeVersion} is active now. Run the
              calibration again before approving.
            </Alert>
          ) : null}
          {cal?.finished_at ? (
            <p className="text-xs text-muted-foreground">Finished {formatDateTime(cal.finished_at)}</p>
          ) : null}
          {admin && runActions.length ? (
            <div className="flex flex-wrap justify-end gap-2">{runActions.map(button)}</div>
          ) : null}
        </CardBody>
      </Card>

      {cal?.status === "completed" ? (
        <Card>
          <CardHeader
            title="Gate results"
            description="Both wordings on the same alerts, with the same service facts and triage rule"
          />
          <CardBody>
            <GateResults cal={cal} />
          </CardBody>
        </Card>
      ) : null}

      {showFinal ? <FinalReview set={set} admin={admin} actions={finalActions.map(button)} /> : null}

      {gateFailed ? (
        <FailureExplanation
          set={set}
          admin={admin && canCalibrate}
          busy={busy !== null}
          onRerun={(o) => {
            setOverrides(o);
            setConfirming("calibrate");
          }}
        />
      ) : null}

      <RunHistory set={set} />

      {confirming ? (
        <ConfirmDialog
          open
          title={
            confirming === "activate" && olderProfile
              ? "Activate a version made from an older profile?"
              : CONFIRM[confirming].title
          }
          confirmLabel={
            confirming === "activate" && olderProfile
              ? "Activate anyway"
              : CONFIRM[confirming].label
          }
          destructive={
            CONFIRM[confirming].destructive ||
            (confirming === "activate" && olderProfile)
          }
          onConfirm={() => void run(confirming)}
          onCancel={() => {
            setConfirming(null);
            setOverrides(null);
          }}
        >
          {CONFIRM[confirming].body(set.version)}
          {confirming === "calibrate" && (overrides ?? cal?.alert_overrides ?? []).length
            ? ` ${(overrides ?? cal?.alert_overrides ?? []).length} change(s) to the test alerts are included.`
            : ""}
          {confirming === "activate" && olderProfile ? (
            <Alert tone="warning" className="mt-3">
              It was made from{" "}
              {set.profile_name
                ? `an older ${set.profile_name} profile${set.profile_label ? ` (“${set.profile_label}”)` : ""}`
                : "an older profile"}
              , not the current one in the service map. Its calibration used
              that profile&apos;s services and facts, but live triage will use
              the service map&apos;s, so it may rate alerts differently than its
              test showed. To match them, upload that profile again (Triage
              setup) or draft a new version from the current one.
            </Alert>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </>
  );
}

// --- wording ---------------------------------------------------------------------

function DiffCard({ set, activeVersion }: { set: QuestionSetDetail; activeVersion: number | undefined }) {
  // Comparing with the active version says nothing when it is this one or the built-in.
  const canCompareActive = activeVersion !== undefined && activeVersion !== 0 && !set.active;
  const [choice, setChoice] = useState<"active" | "builtin">("active");
  const against = canCompareActive ? choice : "builtin";
  if (set.version === 0 && !canCompareActive) return null;
  const showBuiltin = set.version !== 0;

  return (
    <Card>
      <CardHeader
        title="What changes"
        description={
          against === "active" ? `Compared with version ${activeVersion} (active)` : "Compared with the built-in wording"
        }
        action={
          canCompareActive && showBuiltin ? (
            <div className="flex shrink-0 gap-1" role="group" aria-label="Compare with">
              {(["active", "builtin"] as const).map((c) => (
                <Button
                  key={c}
                  size="sm"
                  variant={against === c ? "secondary" : "ghost"}
                  aria-pressed={against === c}
                  onClick={() => setChoice(c)}
                >
                  {c === "active" ? "Active" : "Built-in"}
                </Button>
              ))}
            </div>
          ) : undefined
        }
      />
      <CardBody>
        <WordingDiff
          changes={against === "active" ? set.changes_from_active : set.changes_from_builtin}
          emptyText="The wording is the same."
        />
      </CardBody>
    </Card>
  );
}

const ORIGIN_TONE: Record<WordingSource, Tone> = {
  ai: "info",
  ai_edited: "warning",
  hand: "info",
  rubric: "success",
  unchanged: "neutral",
};

function WordingCard({ set }: { set: QuestionSetDetail }) {
  const wording = toWording(set.questions);
  return (
    <Card>
      <CardHeader
        title="Full wording"
        description={set.origin ? "Each question says where its wording came from" : undefined}
      />
      <CardBody className="space-y-5">
        {FIELD_GROUPS.map((group) => (
          <section key={group.title}>
            <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold">
              {group.title}
              {set.origin ? (
                <Badge tone={ORIGIN_TONE[set.origin.questions[group.question]]}>
                  {wordingSourceText(set.origin.questions[group.question], set.based_on_version)}
                </Badge>
              ) : null}
            </h3>
            <dl className="mt-1 divide-y text-sm">
              {group.fields.map((f) => (
                <div key={f.field} className="grid gap-1 py-2 sm:grid-cols-[9rem_minmax(0,1fr)]">
                  <dt className="text-muted-foreground">{f.label}</dt>
                  <dd className="break-words">{wording[f.field]}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </CardBody>
    </Card>
  );
}
