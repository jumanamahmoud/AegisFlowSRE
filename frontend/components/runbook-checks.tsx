"use client";

// A runbook's checks (FR-11): questions AegisFlow answers itself from metrics,
// logs and deploys. Writing them (CheckEditor), reading them (CheckList) and
// their answers on an incident (CheckResults).

import { Plus, X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input, Select } from "@/components/ui/field";
import { formatDateTime, type Tone } from "@/lib/format";
import type { CheckAnswer, CheckedRunbook, CheckOptions, RunbookCheck } from "@/lib/types";

export const MAX_CHECKS = 5;

/** What follows the number, as the threshold is typed. A ratio is typed as a percentage. */
export function checkUnit(unit: RunbookCheck["unit"]): string {
  return { percent: "%", ratio: "%", ms: " ms", s: " s", per_second: "/s", count: "" }[unit ?? "count"];
}

const hoursText = (hours: number) => (hours === 1 ? "hour" : `${hours} hours`);

/** A check in words; the backend words it the same way (services/runbook_checks.py). */
export function checkLabel(c: RunbookCheck): string {
  const service = c.service_id ?? "the affected service";
  if (c.kind === "metric") return `${c.metric} on ${service} is ${c.op} ${c.value}${checkUnit(c.unit)}`;
  if (c.kind === "logs") return `The logs of ${service} contain “${c.contains}”`;
  return `${c.service_id ?? "The affected service"} was deployed in the ${hoursText(c.hours ?? 1)} before the incident`;
}

/** The checks as written, before any incident has answered them. */
export function CheckList({ checks }: { checks: RunbookCheck[] }) {
  return (
    <ul className="space-y-2">
      {checks.map((c, i) => (
        <li key={i} className="rounded-lg border px-3 py-2 text-sm">
          <p className="font-medium break-words">{checkLabel(c)}</p>
          {c.if_yes ? <p className="mt-0.5 break-words text-muted-foreground">If yes: {c.if_yes}</p> : null}
          {c.if_no ? <p className="mt-0.5 break-words text-muted-foreground">If no: {c.if_no}</p> : null}
          {c.confirms ? <p className="mt-0.5 text-xs text-muted-foreground">Yes means this is the problem</p> : null}
        </li>
      ))}
    </ul>
  );
}

const ANSWERS: Record<CheckAnswer, { text: string; tone: Tone }> = {
  yes: { text: "Yes", tone: "info" },
  no: { text: "No", tone: "neutral" },
  unknown: { text: "Unknown", tone: "warning" },
};

/** What the checks said on an incident. */
export function CheckResults({ checked, nameOf }: { checked: CheckedRunbook; nameOf?: (email: string) => string }) {
  const by = checked.checked_by ? (nameOf?.(checked.checked_by) ?? checked.checked_by) : null;
  return (
    <section aria-label="Checks" className="mt-3 space-y-2">
      <p className="text-xs text-muted-foreground">
        Checked {by ? `for ${by}` : "before the AI analysis"} on {formatDateTime(checked.checked_at)}
      </p>
      <ul className="space-y-2">
        {checked.results.map((r, i) => (
          <li key={i} className="flex items-start gap-2 rounded-lg border px-3 py-2 text-sm">
            <Badge tone={ANSWERS[r.answer].tone} className="mt-0.5 shrink-0">
              {ANSWERS[r.answer].text}
            </Badge>
            <div className="min-w-0">
              <p className="font-medium break-words">{r.label}</p>
              <p className="text-xs break-words text-muted-foreground">{r.detail}</p>
              {r.then ? <p className="mt-1 break-words">→ {r.then}</p> : null}
            </div>
          </li>
        ))}
      </ul>
      {checked.outdated ? (
        <p className="text-xs text-amber-700 dark:text-amber-300">
          The runbook was edited after this, so these answers may not match its checks now.
        </p>
      ) : null}
    </section>
  );
}

// --- writing them -------------------------------------------------------------

/** A check while it is typed: numbers are still text. */
export interface CheckDraft {
  key: number;
  kind: RunbookCheck["kind"];
  /** Empty on a deploy check: the affected service. */
  service_id: string;
  metric: string;
  unit: RunbookCheck["unit"];
  op: "above" | "below";
  value: string;
  contains: string;
  hours: string;
  confirms: boolean;
  if_yes: string;
  if_no: string;
}

let nextKey = 0;

export function draftOf(check?: RunbookCheck): CheckDraft {
  return {
    key: nextKey++,
    kind: check?.kind ?? "metric",
    service_id: check?.service_id ?? "",
    metric: check?.metric ?? "",
    unit: check?.unit ?? null,
    op: check?.op ?? "above",
    value: check?.value == null ? "" : String(check.value),
    contains: check?.contains ?? "",
    hours: check?.hours == null ? "1" : String(check.hours),
    confirms: check?.confirms ?? true,
    if_yes: check?.if_yes ?? "",
    if_no: check?.if_no ?? "",
  };
}

/** What is still missing, or null. */
export function checkProblem(d: CheckDraft): string | null {
  if (d.kind === "metric") {
    if (!d.metric) return "Choose a metric.";
    if (!d.value.trim() || !Number.isFinite(Number(d.value))) return "Give a number to compare it with.";
  } else if (d.kind === "logs") {
    if (!d.service_id) return "Choose whose logs to search.";
    if (d.contains.trim().length < 2) return "Give at least 2 characters to look for.";
  } else if (!(Number(d.hours) > 0 && Number(d.hours) <= 72)) return "Give a number of hours, up to 72.";
  return null;
}

export function checkFromDraft(d: CheckDraft): RunbookCheck {
  const metric = d.kind === "metric";
  return {
    kind: d.kind,
    service_id: d.service_id || null,
    metric: metric ? d.metric : null,
    unit: metric ? d.unit : null,
    op: metric ? d.op : null,
    value: metric ? Number(d.value) : null,
    contains: d.kind === "logs" ? d.contains.trim() : null,
    hours: d.kind === "deploy" ? Number(d.hours) : null,
    confirms: d.confirms,
    if_yes: d.if_yes.trim(),
    if_no: d.if_no.trim(),
  };
}

export function CheckEditor({
  checks,
  onChange,
  options,
  services,
  showProblems,
}: {
  checks: CheckDraft[];
  onChange: (checks: CheckDraft[]) => void;
  /** Undefined while loading, or when it failed. */
  options: CheckOptions | undefined;
  /** Every service, for deploy checks. */
  services: string[];
  showProblems: boolean;
}) {
  const set = (key: number, change: Partial<CheckDraft>) =>
    onChange(checks.map((c) => (c.key === key ? { ...c, ...change } : c)));
  return (
    <div className="space-y-4">
      {checks.map((c, i) => (
        <CheckRow
          key={c.key}
          n={i + 1}
          check={c}
          set={(change) => set(c.key, change)}
          remove={() => onChange(checks.filter((x) => x.key !== c.key))}
          options={options}
          services={services}
          problem={showProblems ? checkProblem(c) : null}
        />
      ))}
      {checks.length < MAX_CHECKS ? (
        <Button type="button" variant="outline" onClick={() => onChange([...checks, draftOf()])}>
          <Plus aria-hidden />
          Add a check
        </Button>
      ) : (
        <p className="text-xs text-muted-foreground">A runbook can have {MAX_CHECKS} checks.</p>
      )}
    </div>
  );
}

const metricKey = (service: string, metric: string) => `${service}\n${metric}`;

function CheckRow({
  n,
  check: c,
  set,
  remove,
  options,
  services,
  problem,
}: {
  n: number;
  check: CheckDraft;
  set: (change: Partial<CheckDraft>) => void;
  remove: () => void;
  options: CheckOptions | undefined;
  services: string[];
  problem: string | null;
}) {
  const id = `rb-check-${c.key}`;
  const metrics = (options?.services ?? []).flatMap((s) => s.metrics.map((m) => ({ service: s.service_id, ...m })));
  const withLogs = (options?.services ?? []).filter((s) => s.logs).map((s) => s.service_id);
  const chosen = c.metric ? metricKey(c.service_id, c.metric) : "";
  const unit = checkUnit(c.unit).trim();
  const missing =
    !options || c.kind === "deploy"
      ? null
      : c.kind === "metric"
        ? !metrics.length
          ? "No service has metrics set up in the system profile yet."
          : !options.metrics_connected
            ? "Prometheus isn't connected, so this check would say Unknown."
            : null
        : !withLogs.length
          ? "No service has a log query set up in the system profile yet."
          : !options.logs_connected
            ? "Loki isn't connected, so this check would say Unknown."
            : null;

  return (
    <fieldset className="space-y-3 rounded-lg border p-4" data-problem={problem ? "" : undefined}>
      <legend className="sr-only">Check {n}</legend>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-semibold" aria-hidden>
          Check {n}
        </span>
        <Button type="button" variant="ghost" size="sm" onClick={remove} aria-label={`Remove check ${n}`}>
          <X aria-hidden />
          Remove
        </Button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Look at" htmlFor={`${id}-kind`}>
          <Select
            id={`${id}-kind`}
            value={c.kind}
            onChange={(e) =>
              set({ kind: e.target.value as CheckDraft["kind"], service_id: "", metric: "", unit: null })
            }
          >
            <option value="metric">A metric</option>
            <option value="logs">Logs</option>
            <option value="deploy">Deploys</option>
          </Select>
        </Field>
        {c.kind === "metric" ? (
          <>
            <Field label="Metric" htmlFor={`${id}-metric`}>
              <Select
                id={`${id}-metric`}
                value={chosen}
                onChange={(e) => {
                  const m = metrics.find((x) => metricKey(x.service, x.name) === e.target.value);
                  if (m) set({ service_id: m.service, metric: m.name, unit: m.unit });
                }}
              >
                <option value="">{options ? "Choose…" : "Loading…"}</option>
                {chosen && !metrics.some((m) => metricKey(m.service, m.name) === chosen) ? (
                  <option value={chosen}>
                    {c.metric} · {c.service_id}
                    {options ? " (no longer set up)" : ""}
                  </option>
                ) : null}
                {metrics.map((m) => (
                  <option key={metricKey(m.service, m.name)} value={metricKey(m.service, m.name)}>
                    {m.name} · {m.service}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Is" htmlFor={`${id}-op`}>
              <Select id={`${id}-op`} value={c.op} onChange={(e) => set({ op: e.target.value as CheckDraft["op"] })}>
                <option value="above">Above</option>
                <option value="below">Below</option>
              </Select>
            </Field>
            <Field label={unit ? `Number (${unit})` : "Number"} htmlFor={`${id}-value`}>
              <Input
                id={`${id}-value`}
                type="number"
                step="any"
                value={c.value}
                onChange={(e) => set({ value: e.target.value })}
                placeholder="e.g. 90"
              />
            </Field>
          </>
        ) : (
          <Field label={c.kind === "logs" ? "Logs of" : "Service"} htmlFor={`${id}-service`}>
            <Select id={`${id}-service`} value={c.service_id} onChange={(e) => set({ service_id: e.target.value })}>
              <option value="">{c.kind === "logs" ? "Choose…" : "The affected service"}</option>
              {[...new Set([...(c.kind === "logs" ? withLogs : services), ...(c.service_id ? [c.service_id] : [])])].map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {c.kind === "logs" ? (
          <Field label="Contain the text" htmlFor={`${id}-contains`} hint="In the last 30 minutes. Capitals don't matter.">
            <Input
              id={`${id}-contains`}
              value={c.contains}
              maxLength={100}
              onChange={(e) => set({ contains: e.target.value })}
              placeholder="e.g. too many clients"
            />
          </Field>
        ) : null}
        {c.kind === "deploy" ? (
          <Field label="Hours before the incident" htmlFor={`${id}-hours`}>
            <Input
              id={`${id}-hours`}
              type="number"
              step="any"
              min={0}
              max={72}
              value={c.hours}
              onChange={(e) => set({ hours: e.target.value })}
            />
          </Field>
        ) : null}
        <Field label="If yes, do (optional)" htmlFor={`${id}-yes`}>
          <Input id={`${id}-yes`} value={c.if_yes} maxLength={300} onChange={(e) => set({ if_yes: e.target.value })} />
        </Field>
        <Field label="If no, do (optional)" htmlFor={`${id}-no`}>
          <Input id={`${id}-no`} value={c.if_no} maxLength={300} onChange={(e) => set({ if_no: e.target.value })} />
        </Field>
      </div>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={c.confirms}
          onChange={(e) => set({ confirms: e.target.checked })}
        />
        Yes means this is the problem this runbook solves
      </label>
      {missing ? <p className="text-xs text-amber-700 dark:text-amber-300">{missing}</p> : null}
      {problem ? <p className="text-xs text-destructive">{problem}</p> : null}
    </fieldset>
  );
}
