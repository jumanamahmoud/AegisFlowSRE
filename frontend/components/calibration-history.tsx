// What a calibration's category comparison means, and the version's earlier
// runs: a rerun or an edit no longer wipes out the run before it.

import { Badge } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert } from "@/components/ui/field";
import { formatDateTime } from "@/lib/format";
import { versionLabel } from "@/lib/questions";
import type { CalibrationRun, CategoryChanges, QuestionSetDetail } from "@/lib/types";

function IdList({ ids }: { ids: string[] }) {
  if (!ids.length) return <span className="text-muted-foreground">none</span>;
  return (
    <span className="break-words">
      {ids.map((id, i) => (
        <span key={id}>
          {i ? ", " : ""}
          <code className="font-mono text-xs">{id}</code>
        </span>
      ))}
    </span>
  );
}

/**
 * The category scores side by side, the alerts behind the difference in both
 * directions, and whether the gap is bigger than Jev's run-to-run variation.
 */
export function CategoryComparison({
  changes,
  version,
  baselineVersion,
}: {
  changes: CategoryChanges;
  version: number;
  baselineVersion: number | undefined;
}) {
  const ref =
    baselineVersion === undefined ? "the reference" : `the reference (${versionLabel(baselineVersion).toLowerCase()})`;
  const gap = changes.candidate - changes.baseline;
  return (
    <section aria-label="Category comparison" className="space-y-2 text-sm">
      <h4 className="font-medium">Categories, alert by alert</h4>
      <p>
        Version {version} got <strong>{changes.candidate}</strong> of {changes.total} right; {ref} got{" "}
        <strong>{changes.baseline}</strong>.
      </p>
      <ul className="list-disc space-y-0.5 pl-5">
        <li>
          Right with version {version}, wrong with the reference ({changes.gained.length}):{" "}
          <IdList ids={changes.gained} />
        </li>
        <li>
          Wrong with version {version}, right with the reference ({changes.lost.length}): <IdList ids={changes.lost} />
        </li>
      </ul>
      {gap === 0 && !changes.gained.length ? null : changes.within_noise ? (
        <Alert
          tone="info"
          title={gap === 0 ? "No difference overall" : `A gap of ${Math.abs(gap)}: within normal variation`}
        >
          Jev doesn&apos;t answer exactly the same way every time: the same wording can score up to {changes.margin}{" "}
          alerts apart between runs. A gap this small says nothing about whether the wording is better or worse, and a
          rerun can pass or fail with no change to the wording.
          {gap < 0 ? " Look at the alerts it got wrong above before deciding whether to edit the wording." : ""}
        </Alert>
      ) : gap < 0 ? (
        <Alert tone="warning" title={`${-gap} fewer right: more than normal variation`}>
          The same wording varies by up to {changes.margin} alerts between runs, so this is likely the wording. Check
          the alerts it got wrong above.
        </Alert>
      ) : (
        <Alert tone="success" title={`${gap} more right: more than normal variation`}>
          The same wording varies by up to {changes.margin} alerts between runs, so this is likely a real improvement.
        </Alert>
      )}
    </section>
  );
}

/** Runs of the current wording that failed before the current one: those replaced by a rerun, up to the last edit. */
export function earlierFailuresOfThisWording(history: CalibrationRun[] | undefined): CalibrationRun[] {
  const out: CalibrationRun[] = [];
  for (const run of history ?? []) {
    if (run.ended_by !== "rerun") break; // replaced by an edit: older wording from here on
    if (run.status === "failed" || run.gate?.passed === false) out.push(run);
  }
  return out;
}

function verdict(run: CalibrationRun): { text: string; tone: "success" | "danger" | "warning" } {
  if (run.status === "failed") return { text: "Couldn't finish", tone: "warning" };
  return run.gate?.passed ? { text: "Passed", tone: "success" } : { text: "Failed the gate", tone: "danger" };
}

/** Shown when the current run passed but the same wording failed before it. */
export function EarlierFailuresNotice({ set }: { set: QuestionSetDetail }) {
  const failed = earlierFailuresOfThisWording(set.calibration_history);
  if (!failed.length || !set.calibration_details?.gate?.passed) return null;
  const reasons = [...new Set(failed.flatMap((r) => r.gate?.failures ?? (r.error ? [r.error] : [])))];
  return (
    <Alert
      tone="warning"
      title={`This wording failed ${failed.length === 1 ? "an earlier run" : `${failed.length} earlier runs`} before passing`}
    >
      The latest run passed, but the same wording, unchanged, failed before:
      <ul className="mt-1 list-disc pl-5">
        {reasons.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>
      A pass after a failure is only convincing if the failure was within normal variation. See the earlier runs below.
    </Alert>
  );
}

/** Every earlier run of the version, newest first. */
export function RunHistory({ set }: { set: QuestionSetDetail }) {
  const runs = set.calibration_history ?? [];
  if (!runs.length) return null;
  return (
    <Card>
      <CardHeader
        title={`Earlier calibration runs (${runs.length})`}
        description="Kept when the version was calibrated again or its wording was edited. Newest first"
      />
      <CardBody>
        <ol className="space-y-3">
          {runs.map((run, i) => {
            const v = verdict(run);
            const failures = run.gate?.failures ?? [];
            const alerts = run.diagnostics?.alerts ?? [];
            return (
              <li
                key={`${run.started_at}-${i}`}
                className="space-y-2 rounded-lg border p-3 text-sm"
                aria-label={`Earlier run ${i + 1}`}
              >
                <p className="flex flex-wrap items-center gap-2">
                  <Badge tone={v.tone}>{v.text}</Badge>
                  <span className="text-xs text-muted-foreground">
                    {run.finished_at
                      ? formatDateTime(run.finished_at)
                      : run.started_at
                        ? formatDateTime(run.started_at)
                        : ""}
                    {run.started_by ? ` · ${run.started_by}` : ""}
                    {run.baseline_version !== undefined && run.baseline_version !== null
                      ? ` · compared with ${versionLabel(run.baseline_version).toLowerCase()}`
                      : ""}
                    {run.samples ? ` · ${run.samples} alerts` : ""}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {run.ended_by === "edit"
                      ? "The wording was edited after this run"
                      : "Same wording, calibrated again after this run"}
                  </span>
                </p>
                {run.error ? <p className="text-muted-foreground">{run.error}</p> : null}
                {failures.length ? (
                  <ul className="list-disc pl-5">
                    {failures.map((f) => (
                      <li key={f} className="break-words">
                        {f}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {run.category_changes ? (
                  <details>
                    <summary className="cursor-pointer text-xs font-medium">Categories, alert by alert</summary>
                    <div className="mt-2">
                      <CategoryComparison
                        changes={run.category_changes}
                        version={run.candidate?.version ?? set.version}
                        baselineVersion={run.baseline_version ?? undefined}
                      />
                    </div>
                  </details>
                ) : null}
                {alerts.length ? (
                  <details>
                    <summary className="cursor-pointer text-xs font-medium">
                      Alerts behind the failure ({alerts.length})
                    </summary>
                    <ul className="mt-2 space-y-2">
                      {alerts.map((a) => (
                        <li key={a.id} className="text-xs">
                          <code className="font-mono">{a.id}</code>
                          {a.alert ? <span className="text-muted-foreground"> · {a.alert}</span> : null}
                          <span className="block">
                            Expected {a.expected.category}; version {run.candidate?.version ?? set.version} said{" "}
                            {a.candidate?.category ?? "nothing"}, the reference said {a.baseline?.category ?? "nothing"}
                            .
                          </span>
                          {a.reasons.length ? (
                            <span className="block text-muted-foreground">{a.reasons.join(" ")}</span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </li>
            );
          })}
        </ol>
      </CardBody>
    </Card>
  );
}
