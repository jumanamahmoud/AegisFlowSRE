"use client";

import { cn } from "cn";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";

import { RunHistory } from "@/components/calibration-history";
import { FailureExplanation, FinalReview, GateResults, ProcessView } from "@/components/calibration-views";
import { ProblemAlert, QuestionSetBadge, RollbackButton } from "@/components/question-sets";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { formatDate, formatDateTime } from "@/lib/format";
import {
  FIELD_GROUPS,
  calibrationRunning,
  comparisonVersion,
  gatePassed,
  toWording,
  versionLabel,
  wordingSourceText,
} from "@/lib/questions";
import type { Tone } from "@/lib/format";
import type { AlertOverride, QuestionSetDetail, QuestionSetList, WordingSource } from "@/lib/types";
import { useQuery } from "@/lib/use-query";
import { AdminOnly } from "@/components/admin-only";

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
  return (
    <AdminOnly>
      <QuestionSetView key={version} version={Number(version)} />
    </AdminOnly>
  );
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
  const [activating, setActivating] = useState(false);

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
            <VersionHeading set={data} />
            {admin ? (
              <div className="flex flex-wrap items-start gap-2">
                {data.active ? <RollbackButton activeVersion={version} onDone={() => void refresh()} /> : null}
                {data.status === "retired" && !calibrationRunning(data) ? (
                  <Button onClick={() => setActivating(true)}>Activate</Button>
                ) : null}
                {data.editable ? (
                  <Link href={`/triage/questions/${version}/edit`} className={cn(buttonVariants())}>
                    Edit questions
                  </Link>
                ) : null}
                {version !== 0 ? (
                  <Link
                    href={`/triage/questions/new?from=${version}`}
                    className={cn(buttonVariants({ variant: "outline" }))}
                  >
                    Edit a copy
                  </Link>
                ) : null}
              </div>
            ) : null}
          </div>
          {activating ? (
            <ActivateDialog
              set={data}
              activeVersion={list.data?.active_version}
              onCancel={() => setActivating(false)}
              onDone={async () => {
                setActivating(false);
                await refresh();
              }}
            />
          ) : null}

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
          <WordingCard set={data} />
        </>
      )}
    </div>
  );
}

/** The version's name, its description, when it was made, its profile and who approved it. */
function VersionHeading({ set }: { set: QuestionSetDetail }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <h1 className="flex flex-wrap items-center gap-2 text-3xl font-bold tracking-tight">
        {versionLabel(set.version)}
        <QuestionSetBadge status={set.status} active={set.active} />
      </h1>
      {set.rationale ? <p className="max-w-3xl text-sm break-words">{set.rationale}</p> : null}
      {set.created_at ? <p className="text-xs text-muted-foreground">{formatDate(set.created_at)}</p> : null}
      {set.profile_id ? (
        <p className="text-sm">
          System profile:{" "}
          <Link href={`/triage/profiles/${set.profile_id}`} className="font-medium underline underline-offset-4">
            {set.profile_name ?? "System profile"}
            {set.profile_label ? ` (${set.profile_label})` : ""}
          </Link>
        </p>
      ) : null}
      {set.approved_by ? (
        <p className="text-xs text-muted-foreground/80 italic">Approved by {set.approved_by}</p>
      ) : null}
    </div>
  );
}

/** Putting a retired version back into use, saying exactly what changes. */
function ActivateDialog({
  set,
  activeVersion,
  onCancel,
  onDone,
}: {
  set: QuestionSetDetail;
  activeVersion: number | undefined;
  onCancel: () => void;
  onDone: () => Promise<void>;
}) {
  const { api } = useAuth();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ message: string; errors: string[] } | null>(null);
  const current = activeVersion === undefined ? "the version in use" : versionLabel(activeVersion);
  return (
    <ConfirmDialog
      open
      title={`Put ${versionLabel(set.version).toLowerCase()} back into use?`}
      confirmLabel={busy ? "Activating…" : "Activate"}
      confirmDisabled={busy}
      onCancel={onCancel}
      onConfirm={async () => {
        setBusy(true);
        setProblem(null);
        try {
          await api.activateQuestionSet(set.version);
          await onDone();
        } catch (err) {
          setProblem(
            err instanceof ApiError
              ? { message: err.detail, errors: err.errors }
              : { message: "Something went wrong. Please try again.", errors: [] },
          );
          setBusy(false);
        }
      }}
    >
      <div className="space-y-2">
        <ul className="list-disc space-y-1 pl-5">
          <li>
            Every new alert is rated with the questions of {versionLabel(set.version).toLowerCase()} from now on.
          </li>
          <li>
            {current} stops being used and is retired. It is kept, and can be activated again the same way.
          </li>
          <li>Incidents that were already triaged keep the ratings they have.</li>
          <li>It is used as it is: it isn&apos;t calibrated again first. The change is recorded in History.</li>
        </ul>
        {set.profile_is_current === false ? (
          <Alert tone="warning">
            It was made from an older system profile, not the one in the service map now, so live ratings may differ
            from what its calibration showed.
          </Alert>
        ) : null}
        {problem ? <ProblemAlert title="It wasn't activated" {...problem} /> : null}
      </div>
    </ConfirmDialog>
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
      "Every test alert is rated with these questions and checked against the three rules of the gate. A question set tied to a system profile is tested on alerts that match that profile. It takes a few minutes and uses Jev quota.",
  },
  approve: {
    title: "Approve this version?",
    label: "Approve",
    body: () =>
      "It passed calibration. Approving marks it as ready; triage doesn't change until it is activated.",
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
    body: (v) =>
      `New alerts are rated with version ${v}'s questions straight away. The version in use now is retired: it is kept and can be activated again at any time. Incidents already triaged keep their ratings.`,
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
  const canCalibrate = !running && !set.active && ["draft", "approved", "retired"].includes(set.status);
  const passed = gatePassed(set);
  const compareWith = list ? comparisonVersion(set, list.versions) : null;
  const gateFailed = cal?.status === "completed" && cal.gate?.passed === false && !running;

  const runActions: Action[] = [];
  if (canCalibrate) runActions.push("calibrate");
  if ((set.status === "draft" || set.status === "approved") && !running) runActions.push("reject");
  const finalActions: Action[] = [];
  if (set.status === "draft" && passed && !running) finalActions.push("approve");
  if (set.status === "approved" && !running) finalActions.push("activate");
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
      className={
        a === "approve"
          ? "bg-emerald-600 text-white hover:bg-emerald-700 dark:bg-emerald-600 dark:hover:bg-emerald-500"
          : undefined
      }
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
          description={
            compareWith !== null
              ? `Tests these questions on example alerts with known answers. Version ${compareWith}, the previous version of the same system profile, is rated alongside for comparison.`
              : "Tests these questions on example alerts with known answers. No earlier version of the same system profile was approved, so there is nothing to compare with."
          }
        />
        <CardBody className="space-y-4">
          {problem ? <ProblemAlert title="That didn't work" {...problem} /> : null}
          {!cal?.status ? <p className="text-sm text-muted-foreground">Not calibrated yet.</p> : null}
          <ProcessView set={set} />
          {running ? <p className="text-xs text-muted-foreground">The page updates by itself.</p> : null}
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
            description={
              cal.baseline
                ? `This version judged on its own, then compared with version ${cal.baseline.version} on the same alerts`
                : "This version judged on its own results"
            }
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
        title="Questions"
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
