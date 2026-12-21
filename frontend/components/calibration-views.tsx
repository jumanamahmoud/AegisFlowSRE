"use client";

// The calibration of a question-set version, step by step:
//   ProcessView        where the run is (profile → test alerts → evaluation → gate)
//   GateResults        what was tested and how both versions did
//   FinalReview        gate passed: last wording edits, approve, activate
//   FailureExplanation gate failed: why, alert by alert, and what to do next

import { cn } from "cn";
import { Check, Circle, Loader2, Minus, X } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { CategoryComparison, EarlierFailuresNotice } from "@/components/calibration-history";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { GateVerdict, HowCalibrationWorks } from "@/components/gate-explainer";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { type Tone, formatDateTime } from "@/lib/format";
import { CATEGORY_IDS, LEVEL_NAMES, calibrationRunning } from "@/lib/questions";
import type {
  AlertAnswer,
  AlertOverride,
  AlertSource,
  CalibrationDetails,
  CalibrationMetrics,
  CalibrationStep,
  ExplainedAlert,
  FailureKind,
  JevResult,
  QuestionSetDetail,
  ServiceFacts,
  StepName,
  StepStatus,
  TestAlert,
} from "@/lib/types";

// --- process -------------------------------------------------------------------

const STEP_TITLES: Record<StepName, string> = {
  profile: "Read the system profile",
  alerts: "Prepare test alerts that match the profile",
  evaluation: "Ask Jev with both wordings",
  gate: "Check the gate",
};

const STEP_LOOK: Record<StepStatus, { label: string; tone: Tone }> = {
  pending: { label: "Waiting", tone: "neutral" },
  running: { label: "Running", tone: "info" },
  completed: { label: "Done", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  skipped: { label: "Skipped", tone: "neutral" },
};

/** Every step's state, from what the backend recorded; older runs recorded less, so it is filled in. */
export function calibrationSteps(set: QuestionSetDetail): Record<StepName, CalibrationStep> {
  const cal = set.calibration_details ?? null;
  const recorded = cal?.steps ?? {};
  const running = calibrationRunning(set);
  const stale = cal?.status === "running" && !running;
  const pending: CalibrationStep = { status: "pending" };

  const profile: CalibrationStep =
    recorded.profile ??
    (!cal?.status
      ? pending
      : set.profile_id
        ? { status: "completed", detail: "Tied to a system profile" }
        : { status: "skipped", detail: "No system profile is tied to this version" });
  const alerts: CalibrationStep =
    recorded.alerts ?? (cal?.samples ? { status: "completed", detail: `${cal.samples} alerts` } : pending);

  let evaluation: CalibrationStep = recorded.evaluation ?? pending;
  if (stale) evaluation = { status: "failed", at: cal?.started_at, error: "It never finished. Run it again." };
  else if (!recorded.evaluation && cal?.status === "running") evaluation = { status: "running", at: cal.started_at };
  else if (!recorded.evaluation && cal?.status === "completed")
    evaluation = { status: "completed", at: cal.finished_at };
  else if (!recorded.evaluation && cal?.status === "failed")
    evaluation = { status: "failed", at: cal.finished_at, error: cal.error };
  if (cal?.status === "failed" && evaluation.status === "running") {
    evaluation = { status: "failed", at: cal.finished_at, error: cal.error };
  }

  let gate: CalibrationStep = recorded.gate ?? pending;
  if (!recorded.gate && cal?.status === "completed" && cal.gate) {
    gate = { status: cal.gate.passed ? "completed" : "failed", at: cal.finished_at };
  }
  if (cal?.status === "failed" && gate.status === "pending") gate = { status: "skipped", detail: "Nothing to check" };
  return { profile, alerts, evaluation, gate };
}

function StepIcon({ status }: { status: StepStatus }) {
  const common = "size-4 shrink-0";
  if (status === "running") return <Loader2 className={cn(common, "animate-spin text-sky-600")} aria-hidden />;
  if (status === "completed") return <Check className={cn(common, "text-emerald-600")} aria-hidden />;
  if (status === "failed") return <X className={cn(common, "text-red-600")} aria-hidden />;
  if (status === "skipped") return <Minus className={cn(common, "text-muted-foreground")} aria-hidden />;
  return <Circle className={cn(common, "text-muted-foreground")} aria-hidden />;
}

export function ProcessView({ set }: { set: QuestionSetDetail }) {
  const cal = set.calibration_details ?? null;
  const steps = calibrationSteps(set);
  const progress = cal?.progress;
  return (
    <ol aria-label="Calibration steps" className="space-y-3">
      {(Object.keys(STEP_TITLES) as StepName[]).map((name, i) => {
        const step = steps[name];
        const look = STEP_LOOK[step.status];
        return (
          <li key={name} className="flex gap-3" aria-label={`${STEP_TITLES[name]}: ${look.label}`}>
            <span className="mt-0.5">
              <StepIcon status={step.status} />
            </span>
            <div className="min-w-0 flex-1 text-sm">
              <p className="flex flex-wrap items-center gap-2">
                <span className="font-medium">
                  {i + 1}. {STEP_TITLES[name]}
                </span>
                <Badge tone={look.tone}>{look.label}</Badge>
                {step.at ? <span className="text-xs text-muted-foreground">{formatDateTime(step.at)}</span> : null}
              </p>
              {step.detail ? <p className="text-muted-foreground">{step.detail}</p> : null}
              {step.error ? (
                <p className="text-red-700 dark:text-red-300" role="alert">
                  {step.error}
                </p>
              ) : null}
              {name === "evaluation" && step.status === "running" && progress?.total ? (
                <div className="mt-1 max-w-sm">
                  <div
                    role="progressbar"
                    aria-label="Jev answers"
                    aria-valuemin={0}
                    aria-valuemax={progress.total}
                    aria-valuenow={progress.done}
                    className="h-1.5 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className="h-full bg-sky-500 transition-all"
                      style={{ width: `${Math.round((100 * progress.done) / progress.total)}%` }}
                    />
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {progress.done} of {progress.total} Jev answers
                  </p>
                </div>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

// --- gate results ----------------------------------------------------------------

export const SOURCE_LABELS: Record<AlertSource, string> = {
  standard: "Standard",
  derived: "From the profile's services",
  rubric: "Severity boundary",
  profile: "Profile sample",
  override: "Changed by a person",
};

export function levelName(n: number | null | undefined) {
  return n === null || n === undefined ? "–" : (LEVEL_NAMES[n] ?? String(n));
}

function idList(ids: string[]) {
  return ids.length ? `${ids.length} (${ids.join(", ")})` : "0";
}

export function MetricsTable({
  candidate,
  baseline,
  threshold,
}: {
  candidate: { version: number; metrics: CalibrationMetrics };
  baseline?: { version: number; metrics: CalibrationMetrics } | null;
  threshold: number | undefined;
}) {
  const rows: [string, (m: CalibrationMetrics) => string][] = [
    ["Category right", (m) => `${m.category_correct} of ${m.total}`],
    ["Severity exactly right", (m) => `${m.severity_exact} of ${m.total}`],
    ["Serious alerts skipping the AI", (m) => idList(m.missed_serious)],
    ["Unknown alerts not reviewed", (m) => idList(m.unknown_not_reviewed)],
    ["Sent to review", (m) => `${m.reviews} of ${m.total}`],
    ["AI runs", (m) => `${m.ai_runs} of ${m.total}`],
  ];
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          <tr className="border-b">
            <th className="py-2 pr-4 font-medium">
              {threshold === undefined ? "Measure" : `At escalation threshold ${threshold}`}
            </th>
            <th className="py-2 pr-4 font-medium">Version {candidate.version}</th>
            {baseline ? <th className="py-2 font-medium">Version {baseline.version} (for comparison)</th> : null}
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map(([label, value]) => (
            <tr key={label}>
              <th scope="row" className="py-2 pr-4 font-normal text-muted-foreground">
                {label}
              </th>
              <td className="py-2 pr-4">{value(candidate.metrics)}</td>
              {baseline ? <td className="py-2">{value(baseline.metrics)}</td> : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function answerText(r: JevResult | undefined) {
  if (!r) return "No answer";
  return `${r.incident_category}, ${levelName(r.severity_score)}, escalation ${r.escalation_noul.toFixed(2)}`;
}

/** The policy, the metrics of both versions and every alert that was tested. */
export function GateResults({ cal }: { cal: CalibrationDetails }) {
  const p = cal.policy;
  const set = cal.alert_set;
  const flagged = new Set([
    ...(cal.candidate?.metrics.missed_serious ?? []),
    ...(cal.candidate?.metrics.unknown_not_reviewed ?? []),
    ...Object.keys(cal.failed_samples ?? {}),
  ]);
  const cand = new Map((cal.results?.candidate ?? []).map((r) => [r.id, r]));
  const base = new Map((cal.results?.baseline ?? []).map((r) => [r.id, r]));
  return (
    <div className="space-y-4">
      <GateVerdict cal={cal} />
      {!cal.gate?.passed && cal.gate?.failures.length ? (
        <section aria-label="Why it didn't pass" className="text-sm">
          <h4 className="font-medium">Why it didn&apos;t pass</h4>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
            {cal.gate.failures.map((f) => (
              <li key={f} className="break-words">
                {f.charAt(0).toUpperCase() + f.slice(1)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <HowCalibrationWorks floor={cal.accuracy_floor} />
      {cal.gate_notes?.length ? (
        <section aria-label={`Compared with version ${cal.baseline?.version ?? ""}`} className="text-sm">
          <h4 className="font-medium">Compared with version {cal.baseline?.version} (information only)</h4>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
            {cal.gate_notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </section>
      ) : null}
      {p ? (
        <dl className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground" aria-label="Triage rule used">
          <div>
            <dt className="inline">Escalation threshold </dt>
            <dd className="inline font-medium text-foreground">{p.escalation_threshold}</dd>
          </div>
          <div>
            <dt className="inline">Severity threshold </dt>
            <dd className="inline font-medium text-foreground">{levelName(p.severity_threshold)}</dd>
          </div>
          <div>
            <dt className="inline">Review below confidence </dt>
            <dd className="inline font-medium text-foreground">
              {p.min_category_confidence} / {p.min_severity_confidence}
            </dd>
          </div>
        </dl>
      ) : null}
      {cal.candidate ? (
        <MetricsTable candidate={cal.candidate} baseline={cal.baseline} threshold={p?.escalation_threshold} />
      ) : null}
      {cal.category_changes ? (
        <CategoryComparison
          changes={cal.category_changes}
          version={cal.candidate?.version ?? 0}
          baselineVersion={cal.baseline_version ?? undefined}
        />
      ) : null}
      {set ? (
        <details className="text-sm">
          <summary className="cursor-pointer font-medium">
            Alerts tested ({set.alerts.length}
            {set.source === "profile" ? ", matched to the profile" : ", standard set"})
          </summary>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full min-w-3xl text-left text-xs">
              <thead className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <tr className="border-b">
                  <th className="py-2 pr-3 font-medium">Alert</th>
                  <th className="py-2 pr-3 font-medium">Expected</th>
                  <th className="py-2 pr-3 font-medium">Version {cal.candidate?.version ?? ""}</th>
                  {cal.baseline ? <th className="py-2 font-medium">Version {cal.baseline.version}</th> : null}
                </tr>
              </thead>
              <tbody className="divide-y align-top">
                {set.alerts.map((a) => (
                  <tr key={a.id} className={flagged.has(a.id) ? "bg-red-50 dark:bg-red-950/40" : undefined}>
                    <td className="py-2 pr-3">
                      <span className="font-mono">{a.id}</span> · <span className="font-mono">{a.service_id}</span>{" "}
                      <Badge>{SOURCE_LABELS[a.source]}</Badge>
                      <span className="block max-w-md break-words text-muted-foreground">{a.alert}</span>
                    </td>
                    <td className="py-2 pr-3 whitespace-nowrap">
                      {a.expected_category}, {levelName(a.expected_severity)}
                    </td>
                    <td className="py-2 pr-3">{answerText(cand.get(a.id))}</td>
                    {cal.baseline ? <td className="py-2">{answerText(base.get(a.id))}</td> : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
      {set?.excluded.length ? (
        <details className="text-sm">
          <summary className="cursor-pointer font-medium">
            Left out of the test ({set.excluded.length})
          </summary>
          <ul className="mt-2 space-y-1 text-xs">
            {set.excluded.map((e) => (
              <li key={e.id}>
                <span className="font-mono">{e.id}</span>
                {e.service_id ? <span className="font-mono"> · {e.service_id}</span> : null}: {e.reasons.join("; ")}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

// --- gate passed: final review ----------------------------------------------------------

/** The last step before going live: final wording edits, then approve and activate. */
export function FinalReview({
  set,
  admin,
  actions,
}: {
  set: QuestionSetDetail;
  admin: boolean;
  actions: React.ReactNode;
}) {
  const approved = set.status === "approved";
  const steps: { title: string; text: string; done: boolean }[] = [
    {
      title: "Read the questions",
      text: set.editable
        ? "Check the questions below one last time. Editing them now clears this result, and the set is tested again."
        : "Check the questions below one last time.",
      done: approved,
    },
    {
      title: "Approve it",
      text: "Confirms the set is ready. Approving doesn't change triage yet.",
      done: approved,
    },
    {
      title: "Activate it",
      text: "New alerts are rated with this set straight away. The set in use now is retired and can be activated again later.",
      done: false,
    },
  ];
  return (
    <section
      aria-label="Final review"
      className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-5 shadow-xs dark:border-emerald-900 dark:bg-emerald-950/20"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Final review</h2>
          <p className="text-sm text-muted-foreground">It passed calibration. Three steps to put it into use:</p>
        </div>
        {admin ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
      </div>
      <EarlierFailuresNotice set={set} />
      <ol className="mt-4 grid gap-3 sm:grid-cols-3">
        {steps.map((step, i) => (
          <li key={step.title} className="rounded-lg border bg-card p-3 text-sm">
            <span className="flex items-center gap-2 font-medium">
              <span
                className={cn(
                  "flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
                  step.done
                    ? "bg-emerald-600 text-white"
                    : "bg-muted text-muted-foreground",
                )}
                aria-hidden
              >
                {i + 1}
              </span>
              {step.title}
              {step.done ? <span className="sr-only">(done)</span> : null}
            </span>
            <p className="mt-1 text-muted-foreground">{step.text}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

// --- gate failed: explanation ------------------------------------------------------------

const KIND_LABELS: Record<FailureKind, string> = {
  missed_serious: "Serious alert skipped the AI",
  unknown_not_reviewed: "Unclear alert not sent to review",
  category_wrong: "Wrong category",
  category_regressed: "Category got worse",
  no_answer: "Jev didn't answer",
};

function Answer({ label, a }: { label: string; a: AlertAnswer | null }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd>
        {a ? (
          <>
            {a.category}, {levelName(a.severity)}, escalation {a.escalation.toFixed(2)}
            <span className="block text-xs text-muted-foreground">
              {a.run_ai ? (a.needs_review ? "AI + review" : "AI") : "Skips the AI"}: {a.decision}
            </span>
          </>
        ) : (
          "No answer"
        )}
      </dd>
    </div>
  );
}

function Facts({ facts }: { facts: ServiceFacts | null }) {
  if (!facts) return <p className="text-xs text-muted-foreground">Jev had no facts about this service.</p>;
  return (
    <p className="text-xs text-muted-foreground">
      Facts Jev had: tier {facts.tier ?? "not set"}
      {facts.depends_on?.length ? `; depends on ${facts.depends_on.join(", ")}` : ""}
      {facts.known_failure_modes?.length ? `; known failure modes: ${facts.known_failure_modes.join("; ")}` : ""}
    </p>
  );
}

type Draft = Record<string, AlertOverride>;

function OverrideControls({
  alert,
  value,
  onChange,
}: {
  alert: ExplainedAlert;
  value: AlertOverride | undefined;
  onChange: (o: AlertOverride | null) => void;
}) {
  const category = value?.expected_category ?? alert.expected.category;
  const severity = value?.expected_severity ?? alert.expected.severity;
  const set = (patch: Partial<AlertOverride>) => {
    const next = { ...value, id: alert.id, ...patch };
    if (next.expected_category === alert.expected.category) delete next.expected_category;
    if (next.expected_severity === alert.expected.severity) delete next.expected_severity;
    if (!next.exclude) delete next.exclude;
    onChange(Object.keys(next).length > 1 ? next : null);
  };
  return (
    <fieldset className="flex flex-wrap items-center gap-3 text-xs">
      <legend className="sr-only">Change the test alert {alert.id}</legend>
      <label className="flex items-center gap-1">
        <input
          type="checkbox"
          className="size-4"
          checked={!!value?.exclude}
          onChange={(e) => set({ exclude: e.target.checked })}
        />
        Leave out of the next run
      </label>
      <label className="flex items-center gap-1">
        Expected category
        <select
          className="rounded-md border bg-background px-1.5 py-1"
          value={category}
          disabled={!!value?.exclude}
          onChange={(e) => set({ expected_category: e.target.value })}
        >
          {CATEGORY_IDS.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-1">
        Expected severity
        <select
          className="rounded-md border bg-background px-1.5 py-1"
          value={severity}
          disabled={!!value?.exclude}
          onChange={(e) => set({ expected_severity: Number(e.target.value) })}
        >
          {LEVEL_NAMES.map((name, i) => (
            <option key={name} value={i}>
              {name}
            </option>
          ))}
        </select>
      </label>
    </fieldset>
  );
}

/** Why the gate failed, alert by alert, and the ways forward. */
export function FailureExplanation({
  set,
  admin,
  busy,
  onRerun,
}: {
  set: QuestionSetDetail;
  admin: boolean;
  busy: boolean;
  onRerun: (overrides: AlertOverride[]) => void;
}) {
  const cal = set.calibration_details ?? null;
  const diag = cal?.diagnostics ?? null;
  const previous = cal?.alert_overrides ?? [];
  const [changes, setChanges] = useState<Draft>({});
  const failures = diag?.failures ?? cal?.gate?.failures ?? [];
  const alerts = diag?.alerts ?? [];
  const changed = Object.keys(changes).length;
  const testAlerts = new Map<string, TestAlert>((cal?.alert_set?.alerts ?? []).map((a) => [a.id, a]));

  function rerun() {
    const merged = new Map(previous.map((o) => [o.id, o]));
    for (const o of Object.values(changes)) merged.set(o.id, { ...merged.get(o.id), ...o });
    onRerun([...merged.values()]);
  }

  return (
    <Card>
      <CardHeader
        title="Why it failed"
        description="It can't be approved or activated until a calibration passes. Fix one of these, then run it again"
      />
      <CardBody className="space-y-4 text-sm">
        <section aria-label="Gate criteria that failed">
          <h3 className="font-medium">Gate criteria that failed</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {failures.map((f) => (
              <li key={f} className="break-words">
                {f}
              </li>
            ))}
          </ul>
        </section>

        {cal?.category_changes && failures.some((f) => f.includes("right category")) ? (
          <CategoryComparison
            changes={cal.category_changes}
            version={set.version}
            baselineVersion={cal.baseline_version ?? undefined}
          />
        ) : null}

        {cal?.gate_notes?.length ? (
          <section aria-label="Before you act on this result">
            <h3 className="font-medium">Before you act on this result</h3>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
              {cal.gate_notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          </section>
        ) : null}

        {alerts.length ? (
          <section aria-label="Alerts behind the failure" className="space-y-3">
            <h3 className="font-medium">Alerts behind it ({alerts.length})</h3>
            <ul className="space-y-3">
              {alerts.map((a) => (
                <li key={a.id} className="space-y-2 rounded-lg border p-3" aria-label={`Alert ${a.id}`}>
                  <p className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs">{a.id}</span>
                    {a.service_id ? <span className="font-mono text-xs">{a.service_id}</span> : null}
                    {a.kinds.map((k) => (
                      <Badge key={k} tone="danger">
                        {KIND_LABELS[k]}
                      </Badge>
                    ))}
                    {a.source ? <Badge>{SOURCE_LABELS[a.source]}</Badge> : null}
                  </p>
                  {a.alert ? <p className="break-words">{a.alert}</p> : null}
                  <dl className="grid gap-2 sm:grid-cols-3">
                    <div>
                      <dt className="text-xs text-muted-foreground">Expected</dt>
                      <dd>
                        {a.expected.category}, {levelName(a.expected.severity)}
                        {a.label_basis ? (
                          <span className="block text-xs text-muted-foreground">Label: {a.label_basis}</span>
                        ) : null}
                      </dd>
                    </div>
                    <Answer label={`Version ${set.version}`} a={a.candidate} />
                    {a.baseline ? (
                      <Answer label={`Version ${cal?.baseline?.version ?? ""}`.trim()} a={a.baseline} />
                    ) : null}
                  </dl>
                  <Facts facts={a.facts} />
                  <div>
                    <p className="text-xs font-medium">Likely reasons</p>
                    <ul className="list-disc pl-5">
                      {a.reasons.map((r) => (
                        <li key={r}>{r}</li>
                      ))}
                    </ul>
                  </div>
                  {admin && testAlerts.has(a.id) ? (
                    <OverrideControls
                      alert={a}
                      value={changes[a.id]}
                      onChange={(o) =>
                        setChanges((c) => {
                          const next = { ...c };
                          if (o) next[a.id] = o;
                          else delete next[a.id];
                          return next;
                        })
                      }
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : (
          <p className="text-muted-foreground">
            No alert-by-alert explanation was recorded for this run. Run the calibration again to get one.
          </p>
        )}

        <section aria-label="What to do next">
          <h3 className="font-medium">What to do next</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {(diag?.actions.length ? diag.actions : ["Adjust the wording in the editor and calibrate again."]).map(
              (a) => (
                <li key={a}>{a}</li>
              ),
            )}
          </ul>
          {admin ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Link
                href={`/triage/questions/new?from=${set.version}`}
                className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
              >
                Adjust the wording in the editor
              </Link>
              {set.profile_id ? (
                <Link
                  href={`/triage/profiles/${set.profile_id}`}
                  className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
                >
                  Edit the profile&apos;s sample alerts
                </Link>
              ) : null}
              <Button size="sm" disabled={busy} onClick={rerun}>
                {busy
                  ? "Starting…"
                  : changed
                    ? `Re-run with ${changed} alert ${changed === 1 ? "change" : "changes"}`
                    : "Re-run calibration"}
              </Button>
              {previous.length ? (
                <span className="text-xs text-muted-foreground">
                  {previous.length} earlier alert {previous.length === 1 ? "change is" : "changes are"} kept
                </span>
              ) : null}
            </div>
          ) : null}
        </section>
      </CardBody>
    </Card>
  );
}
