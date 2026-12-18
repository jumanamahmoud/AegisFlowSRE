"use client";

import { cn } from "cn";
import { CircleCheck, CircleX, Loader2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { ProblemAlert } from "@/components/question-sets";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { formatDateTime, type Tone } from "@/lib/format";
import { calibrationRunning, gatePassed } from "@/lib/questions";
import type {
  CalibrationDetails,
  CalibrationRun,
  CategoryChanges,
  ProfileRow,
  QuestionSetDetail,
  QuestionSetSummary,
} from "@/lib/types";
import { useQuery } from "@/lib/use-query";

const label = "text-xs font-semibold tracking-wide text-muted-foreground uppercase";

/** The version step 3 is about: the newest one of this profile still on its way to going live, else the live one. */
export function versionUnderTest(versions: QuestionSetSummary[]): QuestionSetSummary | null {
  const newest = [...versions].sort((a, b) => b.version - a.version);
  return (
    newest.find((v) => !v.active && (v.status === "draft" || v.status === "approved")) ??
    newest.find((v) => v.active) ??
    null
  );
}

export interface GateLook {
  text: string;
  tone: Tone;
}

/** One pill for where a version's calibration stands. */
export function gateLook(v: QuestionSetSummary | null, activeVersion: number): GateLook {
  if (!v) return { text: "Nothing to test", tone: "neutral" };
  if (v.active) return { text: "Live", tone: "success" };
  const cal = v.calibration;
  if (calibrationRunning(v)) return { text: "Calibrating", tone: "info" };
  if (!cal?.status) return { text: "Not calibrated", tone: "neutral" };
  if (cal.status !== "completed") return { text: "Calibration failed", tone: "danger" };
  if (!cal.gate?.passed) return { text: "Failed", tone: "danger" };
  if (cal.baseline_version !== activeVersion) return { text: "Out of date", tone: "warning" };
  return { text: v.status === "approved" ? "Approved" : "Passed", tone: "success" };
}

// --- the three-step strip ------------------------------------------------------------

function StripCard({
  n,
  name,
  pill,
  title,
  detail,
  current,
}: {
  n: number;
  name: string;
  pill: GateLook;
  title: string;
  detail: string;
  current: boolean;
}) {
  return (
    <a
      href={`#step-${n}`}
      aria-current={current ? "step" : undefined}
      className={cn(
        "flex flex-col gap-1 rounded-xl border bg-card p-5 shadow-xs transition-colors hover:bg-muted/40",
        current && "border-primary bg-accent/50",
      )}
    >
      <span className="flex items-center justify-between gap-2">
        <span className={cn(label, current && "text-foreground")}>
          Step {n} · {name}
        </span>
        <Badge tone={pill.tone}>{pill.text}</Badge>
      </span>
      <span className="font-semibold break-words">{title}</span>
      <span className="text-sm text-muted-foreground">{detail}</span>
    </a>
  );
}

function plural(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

/** Where each step stands, at a glance; each card jumps to its step below. */
export function SetupStrip({
  profile,
  versions,
  activeVersion,
  current,
}: {
  profile: ProfileRow | null;
  versions: QuestionSetSummary[];
  activeVersion: number;
  current: 1 | 2 | 3 | null;
}) {
  const newest = versions.length ? versions.reduce((a, b) => (b.version > a.version ? b : a)) : null;
  const tested = versionUnderTest(versions);
  const s = profile?.summary;
  return (
    <section aria-label="Three-step triage setup" className="grid gap-4 md:grid-cols-3">
      <StripCard
        n={1}
        name="System profile"
        pill={profile ? { text: "Loaded", tone: "success" } : { text: "Not uploaded", tone: "neutral" }}
        title={profile ? (profile.filename ?? "Pasted profile") : "No profile yet"}
        detail={
          s
            ? `${plural(s.services, "service")}, ${s.notes_chars ? "notes file attached" : "no notes file"}.`
            : profile
              ? "The profile couldn't be read."
              : "Upload a YAML or JSON description of your services."
        }
        current={current === 1}
      />
      <StripCard
        n={2}
        name="Question draft"
        pill={
          !newest
            ? { text: "None yet", tone: "neutral" }
            : newest.active
              ? { text: `v${newest.version} live`, tone: "success" }
              : newest.status === "approved"
                ? { text: `Approved v${newest.version}`, tone: "info" }
                : newest.status === "draft"
                  ? { text: `Draft v${newest.version}`, tone: "info" }
                  : { text: `v${newest.version} ${newest.status}`, tone: "neutral" }
        }
        title={newest ? (newest.drafted_by_model ? "AI category questions + fixed rubric" : "Written by hand") : "No draft yet"}
        detail={
          newest
            ? newest.edited_by
              ? `Edited by ${newest.edited_by}.`
              : newest.created_by
                ? `Made by ${newest.created_by}.`
                : "Ready to test."
            : profile
              ? "Draft the questions with the AI or by hand."
              : "Needs a profile first."
        }
        current={current === 2}
      />
      <StripCard
        n={3}
        name="Calibration gate"
        pill={tested ? gateLook(tested, activeVersion) : { text: "Locked", tone: "neutral" }}
        title={tested ? `Version ${tested.version}` : "Nothing to test yet"}
        detail={
          !tested
            ? "Needs a draft first."
            : tested.active
              ? "In use for live triage."
              : gatePassed(tested, activeVersion)
                ? tested.status === "approved"
                  ? "Approved: ready to activate."
                  : "Ready to approve and switch on for live triage."
                : tested.calibration?.status === "completed"
                  ? "Fix the wording or the test alerts, then run it again."
                  : "Run its calibration against the version in use."
        }
        current={current === 3}
      />
    </section>
  );
}

// --- the gate card -------------------------------------------------------------------

function Tile({ name, value, note, good }: { name: string; value: string; note: string; good: boolean | null }) {
  return (
    <div className="flex flex-col gap-1 rounded-lg bg-muted/60 p-4">
      <span className={label}>{name}</span>
      <span
        className={cn(
          "font-heading text-lg font-semibold tabular-nums",
          good === true && "text-emerald-700 dark:text-emerald-400",
          good === false && "text-destructive",
        )}
      >
        {value}
      </span>
      <span className="text-sm text-muted-foreground">{note}</span>
    </div>
  );
}

const DOWNGRADE = "serious alerts rated lower than with the version in use: ";

function downgrades(failures: string[] | undefined): string[] {
  const line = (failures ?? []).find((f) => f.startsWith(DOWNGRADE));
  return line ? line.slice(DOWNGRADE.length).split(", ").filter(Boolean) : [];
}

function categoryText(c: CategoryChanges | undefined, cal: Pick<CalibrationDetails, "candidate" | "baseline">) {
  const cand = c?.candidate ?? cal.candidate?.metrics.category_correct;
  const base = c?.baseline ?? cal.baseline?.metrics.category_correct;
  if (cand === undefined || base === undefined) return null;
  return { cand, base, total: c?.total ?? cal.candidate?.metrics.total, margin: c?.margin, noise: c?.within_noise };
}

function GateTiles({ cal }: { cal: CalibrationDetails }) {
  const m = cal.candidate?.metrics;
  const unknownAlerts = (cal.alert_set?.alerts ?? []).filter((a) => a.expected_category === "unknown").length;
  const notRouted = m?.unknown_not_reviewed.length ?? 0;
  const cat = categoryText(cal.category_changes, cal);
  const down = downgrades(cal.gate?.failures);
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Tile
        name="Missed serious alerts"
        value={`${m?.missed_serious.length ?? 0} missed`}
        note="Safety target: 0"
        good={(m?.missed_serious.length ?? 0) === 0}
      />
      <Tile
        name={'"Unknown" alerts sent to a person'}
        value={notRouted ? `${notRouted} not sent` : "100% sent"}
        note={
          notRouted
            ? `${notRouted} of ${unknownAlerts || notRouted} would skip review`
            : unknownAlerts
              ? `All ${unknownAlerts} flagged for a person`
              : "No unknown alerts in this test"
        }
        good={notRouted === 0}
      />
      <Tile
        name={`Category accuracy vs v${cal.baseline_version ?? 0}`}
        value={cat ? `${cat.cand} / ${cat.base}` : "–"}
        note={
          !cat
            ? "Not measured"
            : cat.margin
              ? `Out of ${cat.total}; runs vary by up to ±${cat.margin}`
              : `Right out of ${cat.total}, this version vs the one in use`
        }
        good={cat ? cat.cand >= cat.base : null}
      />
      <Tile
        name="Serious alerts rated lower"
        value={`${down.length} ${down.length === 1 ? "alert" : "alerts"}`}
        note="Checked against the fixed severity rubric"
        good={down.length === 0}
      />
    </div>
  );
}

type Action = "approve" | "activate";

const CONFIRM: Record<Action, { title: string; label: string; body: (v: number) => string }> = {
  approve: {
    title: "Approve this version?",
    label: "Approve",
    body: () => "It passed calibration. Approving doesn't change triage yet; activating does.",
  },
  activate: {
    title: "Activate this version?",
    label: "Activate",
    body: (v) => `New alerts are triaged with version ${v} straight away. You can roll back to the built-in at any time.`,
  },
};

interface HistoryRow {
  run: number;
  category: string;
  verdict: GateLook;
  when?: string;
}

function historyRows(set: QuestionSetDetail): HistoryRow[] {
  const past: CalibrationRun[] = set.calibration_history ?? [];
  const rows: HistoryRow[] = [];
  const cal = set.calibration_details;
  const text = (c: ReturnType<typeof categoryText>) =>
    c ? `${c.cand} vs ${c.base}${c.noise && c.cand !== c.base ? " (noise)" : ""}` : "–";
  const verdict = (status: string | undefined, passed: boolean | undefined): GateLook =>
    status === "running"
      ? { text: "Running", tone: "info" }
      : status !== "completed"
        ? { text: "Error", tone: "danger" }
        : passed
          ? { text: "Passed", tone: "success" }
          : { text: "Failed", tone: "danger" };
  if (cal?.status) {
    rows.push({
      run: past.length + 1,
      category: text(categoryText(cal.category_changes, cal)),
      verdict: verdict(cal.status, cal.gate?.passed),
      when: cal.finished_at ?? cal.started_at,
    });
  }
  past.forEach((r, i) =>
    rows.push({
      run: past.length - i,
      category: text(categoryText(r.category_changes, r)),
      verdict: verdict(r.status, r.gate?.passed),
      when: r.finished_at ?? r.started_at,
    }),
  );
  return rows;
}

/**
 * Step 3: the version on its way to going live, its gate result in four
 * tiles, approving and activating it, and its calibration runs so far.
 */
export function GateCard({
  version,
  activeVersion,
  admin,
  onChanged,
}: {
  version: number;
  activeVersion: number;
  admin: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const { api } = useAuth();
  const set = useQuery(`question-set:${version}`, () => api.getQuestionSet(version), {
    intervalMs: (d) => (d && calibrationRunning(d) ? 3_000 : null),
  });
  const [confirming, setConfirming] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ message: string; errors: string[] } | null>(null);
  const data = set.data;

  if (!data) {
    return set.error ? (
      <Alert tone="danger" title={`Couldn't load version ${version}`}>
        {set.error}
      </Alert>
    ) : (
      <p className="text-sm text-muted-foreground" role="status">
        Loading version {version}…
      </p>
    );
  }

  const cal = data.calibration_details ?? null;
  const running = calibrationRunning(data);
  const passed = gatePassed(data, activeVersion);
  const look = gateLook(data, activeVersion);
  const actions: Action[] = [];
  if (!running && data.status === "draft" && passed) actions.push("approve");
  if (!running && data.status === "approved") actions.push("activate");
  const rows = historyRows(data);

  async function run(action: Action) {
    setConfirming(null);
    setBusy(true);
    setProblem(null);
    try {
      if (action === "approve") await api.approveQuestionSet(version);
      else await api.activateQuestionSet(version);
    } catch (err) {
      setProblem(
        err instanceof ApiError
          ? { message: err.detail, errors: err.errors }
          : { message: "Something went wrong. Please try again.", errors: [] },
      );
    } finally {
      setBusy(false);
      await Promise.all([set.refresh(), onChanged()]);
    }
  }

  return (
    <div className="grid items-start gap-6 lg:grid-cols-12">
      <article
        aria-label={`Version ${version} calibration gate`}
        className="flex flex-col gap-4 rounded-xl border bg-card p-6 shadow-xs lg:col-span-7"
      >
        <header className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-lg font-semibold tracking-tight">Version {version} calibration gate</h3>
            <p className="font-mono text-xs text-muted-foreground tabular-nums">
              {cal?.status
                ? `Run #${(data.calibration_history?.length ?? 0) + 1} · compared side by side with v${cal.baseline_version ?? 0}`
                : "Not calibrated yet"}
              {cal?.samples ? ` · ${cal.samples} labelled test alerts` : ""}
            </p>
          </div>
          <Badge tone={look.tone}>
            {look.tone === "success" ? (
              <CircleCheck aria-hidden />
            ) : look.tone === "danger" ? (
              <CircleX aria-hidden />
            ) : running ? (
              <Loader2 className="animate-spin" aria-hidden />
            ) : null}
            {data.active ? "Live" : cal?.status === "completed" ? (cal.gate?.passed ? "Gate passed" : "Gate failed") : look.text}
          </Badge>
        </header>

        {problem ? <ProblemAlert title="That didn't work" {...problem} /> : null}

        {cal?.status === "completed" && cal.candidate ? (
          <>
            <GateTiles cal={cal} />
            {!cal.gate?.passed && cal.gate?.failures.length ? (
              <ul className="list-disc space-y-0.5 pl-5 text-sm text-destructive">
                {cal.gate.failures.map((f) => (
                  <li key={f} className="break-words">
                    {f}
                  </li>
                ))}
              </ul>
            ) : null}
            {cal.baseline_version !== activeVersion && !data.active ? (
              <Alert tone="warning">
                It was compared with version {cal.baseline_version}, but version {activeVersion} is active now. Run the
                calibration again before approving.
              </Alert>
            ) : null}
          </>
        ) : running ? (
          <p className="text-sm text-muted-foreground">
            Calibrating{cal?.progress ? `: ${cal.progress.done} of ${cal.progress.total} alerts rated` : ""}. This updates
            by itself.
          </p>
        ) : cal?.status === "failed" ? (
          <Alert tone="danger" title="The calibration didn't finish">
            {cal.error ?? "Open the version to see why and run it again."}
          </Alert>
        ) : data.active ? (
          <p className="text-sm text-muted-foreground">This version is in use for live triage.</p>
        ) : (
          <p className="text-sm text-muted-foreground">
            Open the version and run its calibration: every test alert is rated with this wording and with the version
            in use, side by side.
          </p>
        )}

        <footer className="flex flex-wrap items-center gap-2 border-t pt-3">
          {admin
            ? actions.map((a) => (
                <Button key={a} disabled={busy} onClick={() => setConfirming(a)}>
                  {busy ? "Working…" : `${CONFIRM[a].label} v${version}`}
                </Button>
              ))
            : null}
          {admin && data.editable ? (
            <Link href={`/triage/questions/${version}/edit`} className={buttonVariants({ variant: "outline" })}>
              {cal?.status ? "Edit wording (clears gate)" : "Edit wording"}
            </Link>
          ) : null}
          <Link href={`/triage/questions/${version}`} className={buttonVariants({ variant: "ghost" })}>
            {cal?.status ? "Full results" : admin && !data.active ? "Open to calibrate" : "Open version"}
          </Link>
        </footer>
      </article>

      <div className="space-y-3 lg:col-span-5">
        <h3 className="text-lg font-semibold tracking-tight">Calibration run history (v{version})</h3>
        {rows.length ? (
          <div className="overflow-hidden rounded-xl border bg-card shadow-xs">
            <table className="w-full text-left text-sm">
              <thead className="border-b bg-muted/60 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <tr>
                  <th scope="col" className="px-4 py-2.5">
                    Run
                  </th>
                  <th scope="col" className="px-4 py-2.5">
                    Category vs reference
                  </th>
                  <th scope="col" className="px-4 py-2.5">
                    Verdict
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((r) => (
                  <tr key={r.run}>
                    <td className="px-4 py-3 font-mono tabular-nums" title={r.when ? formatDateTime(r.when) : undefined}>
                      #{r.run}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs tabular-nums">{r.category}</td>
                    <td className="px-4 py-3">
                      <Badge tone={r.verdict.tone}>{r.verdict.text}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No runs yet.</p>
        )}
        <p className="text-sm text-pretty text-muted-foreground">
          Earlier runs stay visible after reruns. A difference within the run-to-run variation can change on a rerun
          with no change to the wording.
        </p>
      </div>

      {confirming ? (
        <ConfirmDialog
          open
          title={CONFIRM[confirming].title}
          confirmLabel={CONFIRM[confirming].label}
          onConfirm={() => void run(confirming)}
          onCancel={() => setConfirming(null)}
        >
          {CONFIRM[confirming].body(version)}
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
