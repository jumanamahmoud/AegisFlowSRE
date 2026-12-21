// Plain-language help for the calibration gate: a one-line verdict, and how the gate works.

import { ChevronRight } from "lucide-react";

import { ACCURACY_FLOOR, accuracyNeeded } from "@/lib/questions";
import type { CalibrationDetails } from "@/lib/types";

function plural(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`;
}

/** One sentence on the result, for someone who doesn't know the system. */
export function gateVerdict(cal: CalibrationDetails): { passed: boolean; text: string } | null {
  const m = cal.candidate?.metrics;
  if (cal.status !== "completed" || !m) return null;
  const floor = cal.accuracy_floor ?? ACCURACY_FLOOR;
  const needed = accuracyNeeded(m.total, floor);
  const pct = m.total ? Math.round((m.category_correct / m.total) * 100) : 0;
  const unanswered = Object.keys(cal.failed_samples ?? {}).length;
  if (cal.gate?.passed) {
    return {
      passed: true,
      text:
        `Passed: every serious test alert still gets an AI analysis, every unclear alert goes to a person, and ` +
        `${m.category_correct} of ${m.total} alerts (${pct}%) were put in the right category (at least ${needed} needed).`,
    };
  }
  const problems = [
    unanswered ? `${plural(unanswered, "alert", "alerts")} got no answer, so the test is incomplete` : null,
    m.missed_serious.length
      ? `${plural(m.missed_serious.length, "serious alert", "serious alerts")} would skip the AI analysis`
      : null,
    m.unknown_not_reviewed.length
      ? `${plural(m.unknown_not_reviewed.length, "unclear alert", "unclear alerts")} would not be sent to a person`
      : null,
    m.category_correct < needed
      ? `only ${m.category_correct} of ${m.total} alerts (${pct}%) were put in the right category, and at least ${needed} are needed`
      : null,
  ].filter(Boolean);
  return {
    passed: false,
    text: `Didn't pass: ${problems.length ? problems.join("; ") : "see the reasons below"}. It can't be approved until it passes.`,
  };
}

/** What the comparison with an earlier version says, or that there was none. */
export function comparisonText(cal: CalibrationDetails): string {
  const base = cal.baseline;
  const m = cal.candidate?.metrics;
  if (!base || !m) {
    return "No earlier version of the same system profile was approved before this one, so there is nothing to compare it with.";
  }
  return (
    `For comparison, version ${base.version} (the previous version for the same system profile) put ` +
    `${base.metrics.category_correct} of ${base.metrics.total} in the right category, against ${m.category_correct} for ` +
    `this one. The comparison is for information only and doesn't change the result.`
  );
}

export function GateVerdict({ cal }: { cal: CalibrationDetails }) {
  const v = gateVerdict(cal);
  if (!v) return null;
  return (
    <div
      role="status"
      className={
        v.passed
          ? "rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100"
          : "rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100"
      }
    >
      <p className="font-medium">{v.text}</p>
      <p className="mt-1 text-xs opacity-80">{comparisonText(cal)}</p>
    </div>
  );
}

/** A collapsed panel explaining what calibration is and what each rule checks. */
export function HowCalibrationWorks({ floor = ACCURACY_FLOOR }: { floor?: number }) {
  return (
    <details className="group rounded-lg border px-3">
      <summary className="flex cursor-pointer list-none items-center gap-2 py-2 text-sm font-medium [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden />
        How calibration works
      </summary>
      <div className="space-y-2 pb-3 text-sm text-muted-foreground">
        <p>
          Before a question set is used on real incidents, it is tested on a set of example alerts whose right
          answers are already known (their category and severity). The test alerts come from the system profile, plus
          a standard set. The quick triage rates each one using this question set&apos;s wording.
        </p>
        <p className="font-medium text-foreground">To pass, all three rules must hold:</p>
        <ol className="list-decimal space-y-1 pl-5">
          <li>
            <span className="text-foreground">No serious alert skips the AI analysis.</span> Every alert labelled High or
            Critical must be sent on for the deeper AI analysis, so nothing serious is waved through.
          </li>
          <li>
            <span className="text-foreground">Unclear alerts go to a person.</span> Every alert labelled
            &ldquo;unknown&rdquo; must be flagged for a person to check, instead of being guessed at.
          </li>
          <li>
            <span className="text-foreground">Most categories are right.</span> At least {Math.round(floor * 100)}% of
            the test alerts must be put in the right category (database, network, application and so on).
          </li>
        </ol>
        <p>
          If an earlier version of the same system profile was approved before, it is rated on the same alerts and
          shown alongside, for information only: it never changes the result. The ratings vary a little from run to
          run, so a difference of one or two alerts between runs is normal.
        </p>
      </div>
    </details>
  );
}
