"use client";

import { cn } from "cn";
import { ArrowLeft, Loader2 } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";

import { ProblemAlert, QuestionSetBadge, RollbackButton, WordingDiff } from "@/components/question-sets";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import { FIELD_GROUPS, calibrationRunning, gatePassed, toWording, versionLabel } from "@/lib/questions";
import type { CalibrationMetrics, QuestionSetDetail, QuestionSetList } from "@/lib/types";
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
                  {formatDateTime(data.created_at)} · {data.created_by}
                  {data.drafted_by_model ? ` · drafted by ${data.drafted_by_model}` : ""}
                  {data.approved_by ? ` · approved by ${data.approved_by}` : ""}
                </p>
              ) : null}
            </div>
            {admin ? (
              <div className="flex flex-wrap items-start gap-2">
                {data.active ? <RollbackButton activeVersion={version} onDone={() => void refresh()} /> : null}
                <Link href={`/triage/questions/new?from=${version}`} className={cn(buttonVariants({ variant: "outline" }))}>
                  New version from this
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

          {version !== 0 ? <CalibrationCard set={data} list={list.data} admin={admin} onChanged={refresh} /> : null}
          <DiffCard set={data} activeVersion={list.data?.active_version} />
          <WordingCard set={data} />
        </>
      )}
    </div>
  );
}

// --- calibration, approval, activation -----------------------------------------

type Action = "calibrate" | "approve" | "reject" | "activate";

const CONFIRM: Record<Action, { title: string; label: string; destructive?: boolean; body: (v: number) => string }> = {
  calibrate: {
    title: "Run the calibration?",
    label: "Run calibration",
    body: () =>
      "Every sample alert is sent to Jev twice, once with this wording and once with the active one. It takes a few minutes and uses Jev quota.",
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

function CalibrationCard({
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
  const [problem, setProblem] = useState<{ message: string; errors: string[] } | null>(null);

  const cal = set.calibration_details ?? null;
  const running = calibrationRunning(set);
  const activeVersion = list?.active_version;
  const canCalibrate = !running && !set.active && ["draft", "approved", "retired"].includes(set.status);
  const passed = activeVersion !== undefined && gatePassed(set, activeVersion);
  const outdated =
    cal?.status === "completed" && activeVersion !== undefined && !set.active && cal.baseline_version !== activeVersion;

  const actions: Action[] = [];
  if (canCalibrate) actions.push("calibrate");
  if (set.status === "draft" && passed && !running) actions.push("approve");
  if ((set.status === "approved" || set.status === "retired") && !running) actions.push("activate");
  if ((set.status === "draft" || set.status === "approved") && !running) actions.push("reject");

  async function run(action: Action) {
    setConfirming(null);
    setBusy(action);
    setProblem(null);
    try {
      if (action === "calibrate") await api.calibrateQuestionSet(set.version);
      else if (action === "approve") await api.approveQuestionSet(set.version);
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

  return (
    <Card>
      <CardHeader
        title="Calibration"
        description="The gate: no serious alert skips the AI, unknown alerts still go to review, and categories are no worse"
      />
      <CardBody className="space-y-4">
        {problem ? <ProblemAlert title="That didn't work" {...problem} /> : null}

        {running ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            Calibrating{cal?.samples ? ` on ${cal.samples} alerts` : ""}… The page updates by itself.
          </p>
        ) : !cal?.status ? (
          <p className="text-sm text-muted-foreground">Not calibrated yet.</p>
        ) : cal.status === "running" ? (
          <Alert tone="warning">The last calibration never finished. Run it again.</Alert>
        ) : cal.status === "failed" ? (
          <Alert tone="danger" title="The calibration failed">
            {cal.error ?? "No details were recorded."}
          </Alert>
        ) : (
          <>
            {cal.gate?.passed ? (
              <Alert tone="success" title="Passed the gate" />
            ) : (
              <Alert tone="danger" title="Didn't pass the gate, so it can't be approved">
                <ul className="list-disc pl-5">
                  {(cal.gate?.failures ?? []).map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              </Alert>
            )}
            {outdated ? (
              <Alert tone="warning">
                It was compared with version {cal.baseline_version}, but version {activeVersion} is active now. Run the
                calibration again before approving.
              </Alert>
            ) : null}
            {cal.candidate && cal.baseline ? (
              <MetricsTable
                candidate={cal.candidate}
                baseline={cal.baseline}
                threshold={cal.policy?.escalation_threshold}
              />
            ) : null}
            {cal.finished_at ? (
              <p className="text-xs text-muted-foreground">Finished {formatDateTime(cal.finished_at)}</p>
            ) : null}
          </>
        )}

        {admin && actions.length ? (
          <div className="flex flex-wrap justify-end gap-2">
            {actions.map((a) => (
              <Button
                key={a}
                variant={a === "reject" ? "destructive" : a === "calibrate" && cal?.status ? "outline" : "default"}
                disabled={busy !== null}
                onClick={() => setConfirming(a)}
              >
                {busy === a ? "Working…" : a === "calibrate" && cal?.status ? "Run again" : CONFIRM[a].label}
              </Button>
            ))}
          </div>
        ) : null}
      </CardBody>

      {confirming ? (
        <ConfirmDialog
          open
          title={CONFIRM[confirming].title}
          confirmLabel={CONFIRM[confirming].label}
          destructive={CONFIRM[confirming].destructive}
          onConfirm={() => void run(confirming)}
          onCancel={() => setConfirming(null)}
        >
          {CONFIRM[confirming].body(set.version)}
        </ConfirmDialog>
      ) : null}
    </Card>
  );
}

function MetricsTable({
  candidate,
  baseline,
  threshold,
}: {
  candidate: { version: number; metrics: CalibrationMetrics };
  baseline: { version: number; metrics: CalibrationMetrics };
  threshold: number | undefined;
}) {
  const list = (ids: string[]) => (ids.length ? `${ids.length} (${ids.join(", ")})` : "0");
  const rows: [string, (m: CalibrationMetrics) => string][] = [
    ["Category right", (m) => `${m.category_correct} of ${m.total}`],
    ["Serious alerts skipping the AI", (m) => list(m.missed_serious)],
    ["Unknown alerts not reviewed", (m) => list(m.unknown_not_reviewed)],
    ["Sent to review", (m) => `${m.reviews} of ${m.total}`],
    ["AI runs", (m) => `${m.ai_runs} of ${m.total}`],
  ];
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="text-xs text-muted-foreground">
          <tr className="border-b">
            <th className="py-2 pr-4 font-medium">
              {threshold === undefined ? "Measure" : `At escalation threshold ${threshold}`}
            </th>
            <th className="py-2 pr-4 font-medium">Version {candidate.version}</th>
            <th className="py-2 font-medium">Version {baseline.version} (reference)</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map(([label, value]) => (
            <tr key={label}>
              <th scope="row" className="py-2 pr-4 font-normal text-muted-foreground">
                {label}
              </th>
              <td className="py-2 pr-4">{value(candidate.metrics)}</td>
              <td className="py-2">{value(baseline.metrics)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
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

function WordingCard({ set }: { set: QuestionSetDetail }) {
  const wording = toWording(set.questions);
  return (
    <Card>
      <CardHeader title="Full wording" />
      <CardBody className="space-y-5">
        {FIELD_GROUPS.map((group) => (
          <section key={group.title}>
            <h3 className="text-sm font-semibold">{group.title}</h3>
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
