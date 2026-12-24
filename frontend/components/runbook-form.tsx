"use client";

// Write or change a runbook (FR-11, responders and administrators).

import { cn } from "cn";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { RichTextEditor } from "@/components/rich-text-editor";
import { CheckEditor, checkFromDraft, checkProblem, draftOf } from "@/components/runbook-checks";
import { ACTION_LABELS } from "@/components/knowledge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Alert, Field, Input, Textarea } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth, useMe, writesRunbooks } from "@/lib/auth";
import { humanize } from "@/lib/format";
import { CATEGORIES, type CoveredFailure, type Runbook, type RunbookInput } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

const STEPS_EXAMPLE = `1. Check the database for connections idle in a transaction.
2. If there was a deploy in the last hour, roll it back.
3. Watch the error rate for 5 minutes.`;

/** Shows the form to those who may use it. (The backend enforces it on every call.) */
export function RunbookWriters({ children }: { children: React.ReactNode }) {
  if (writesRunbooks(useMe())) return <>{children}</>;
  return (
    <Alert tone="warning" title="Only responders and administrators can write runbooks">
      You can still read them all on the{" "}
      <Link href="/runbooks" className="underline underline-offset-4">
        Runbooks page
      </Link>
      .
    </Alert>
  );
}

/** What the backend accepts. */
const LIMITS = { prerequisites: 5000, body: 20000, rollback: 10000 };

type Errors = Partial<Record<"title" | "scope" | "trigger" | "prerequisites" | "body" | "rollback" | "url" | "checks", string>>;

const sameFailure = (a: CoveredFailure, b: CoveredFailure) => a.service_id === b.service_id && a.failure === b.failure;

/** `covering`: start a new runbook for this known failure. */
export function RunbookForm({ runbook, covering }: { runbook?: Runbook; covering?: CoveredFailure }) {
  const { api } = useAuth();
  const router = useRouter();
  const services = useQuery("services", () => api.listServices());
  const options = useQuery("runbook-check-options", () => api.runbookCheckOptions());
  const [draft, setDraft] = useState(() => ({
    title: runbook?.title ?? covering?.failure ?? "",
    service_ids: runbook?.service_ids ?? (covering ? [covering.service_id] : []),
    failures: runbook?.failures ?? (covering ? [covering] : []),
    checks: (runbook?.checks ?? []).map(draftOf),
    categories: runbook?.categories ?? [],
    /** One alert name per line. */
    triggers: (runbook?.triggers ?? []).join("\n"),
    trigger_note: runbook?.trigger_note ?? "",
    prerequisites: runbook?.prerequisites ?? "",
    actions: runbook?.actions ?? [],
    body: runbook?.body ?? "",
    rollback: runbook?.rollback ?? "",
    escalation: runbook?.escalation ?? "",
    url: runbook?.url ?? "",
  }));
  const [errors, setErrors] = useState<Errors>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function set<K extends keyof typeof draft>(key: K, value: (typeof draft)[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
  }

  // Keep a service that has since left the map, so saving doesn't drop it unseen.
  const known = [
    ...new Set([...(services.data ?? []).filter((s) => !s.retired_at).map((s) => s.id), ...draft.service_ids]),
  ].sort();
  // The known failures of the chosen services, and any covered one that was reworded since.
  const failures: CoveredFailure[] = [
    ...(services.data ?? [])
      .filter((s) => draft.service_ids.includes(s.id))
      .flatMap((s) => (s.known_failure_modes ?? []).map((failure) => ({ service_id: s.id, failure }))),
  ];
  for (const f of draft.failures) if (!failures.some((x) => sameFailure(x, f))) failures.push(f);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const input: RunbookInput = {
      title: draft.title.trim(),
      service_ids: draft.service_ids,
      failures: draft.failures.filter((f) => draft.service_ids.includes(f.service_id)),
      checks: draft.checks.map(checkFromDraft),
      actions: draft.actions,
      categories: draft.categories,
      triggers: [...new Set(draft.triggers.split("\n").map((t) => t.trim()).filter(Boolean))],
      trigger_note: draft.trigger_note.trim(),
      prerequisites: draft.prerequisites.trim(),
      body: draft.body.trim(),
      rollback: draft.rollback.trim(),
      escalation: draft.escalation.trim(),
      url: draft.url.trim() || null,
    };
    const found: Errors = {};
    if (input.title.length < 3) found.title = "Name the problem it solves.";
    if (!input.triggers.length && !input.trigger_note) found.trigger = "Give an alert name, or say when to use it.";
    else if (input.triggers.length > 20) found.trigger = "Give at most 20 alert names.";
    else if (input.triggers.some((t) => t.length < 2 || t.length > 200))
      found.trigger = "Each alert name needs 2 to 200 characters.";
    if (!input.service_ids.length && !input.categories.length && !input.triggers.length)
      found.scope = "Choose at least one service or type of problem, or give an alert name, so it can be suggested.";
    if (draft.checks.some(checkProblem)) found.checks = "Finish or remove the checks marked below.";
    if (!input.body && !input.url) found.body = "Write the steps, or add a link to them below.";
    if (input.body && !input.rollback) found.rollback = 'Say how to undo the steps, or write "Nothing to undo".';
    for (const key of ["prerequisites", "body", "rollback"] as const)
      if (input[key].length > LIMITS[key]) found[key] = "This is too long. Shorten it, or split it into two runbooks.";
    if (input.url && !/^https?:\/\//.test(input.url)) found.url = "Start with http:// or https://";
    setErrors(found);
    if (Object.keys(found).length) {
      // Go to the first problem: the form is longer than the screen.
      requestAnimationFrame(() => form.querySelector<HTMLElement>("[data-problem]")?.scrollIntoView?.({ block: "center" }));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = await api.saveRunbook(input, runbook?.id, runbook?.version);
      router.push(`/runbooks/${saved.id}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't save the runbook.");
      setSaving(false);
    }
  }

  return (
    <form
      className="mx-auto max-w-3xl space-y-6"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={runbook ? "Edit runbook" : "New runbook"}
    >
      <div>
        <h1 className="text-3xl font-bold tracking-tight">{runbook ? `Edit ${runbook.ref}` : "New runbook"}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Suggested on incidents that fit, and given to the AI analysis. Don&apos;t put passwords or keys in it.
        </p>
      </div>

      <Part title="About">
        <div data-problem={errors.title ? "" : undefined}>
          <Field label="Title" htmlFor="rb-title" hint="The problem it solves, in a few words." error={errors.title}>
            <Input
              id="rb-title"
              value={draft.title}
              maxLength={200}
              onChange={(e) => set("title", e.target.value)}
              placeholder="e.g. Database connection pool exhausted"
              aria-invalid={!!errors.title}
            />
          </Field>
        </div>
        <Choices
          legend="Services"
          hint="None chosen: any service"
          options={known}
          chosen={draft.service_ids}
          onChange={(v) =>
            setDraft((d) => ({ ...d, service_ids: v, failures: d.failures.filter((f) => v.includes(f.service_id)) }))
          }
          mono
        >
          {services.error ? (
            <p className="text-xs text-amber-700 dark:text-amber-300">
              Couldn&apos;t load the services: {services.error}. You can still choose a type of problem.
            </p>
          ) : !services.data ? (
            <p className="text-xs text-muted-foreground">Loading services…</p>
          ) : null}
        </Choices>
        <Choices
          legend="Types of problem"
          hint="None chosen: any type"
          options={CATEGORIES.filter((c) => c !== "unknown")}
          chosen={draft.categories}
          onChange={(v) => set("categories", v)}
        />
        {failures.length ? (
          <fieldset className="space-y-1.5">
            <legend className="text-sm font-medium">Known failures it covers (optional)</legend>
            {failures.map((f) => (
              <label key={`${f.service_id}\n${f.failure}`} className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={draft.failures.some((x) => sameFailure(x, f))}
                  onChange={(e) =>
                    set("failures", e.target.checked ? [...draft.failures, f] : draft.failures.filter((x) => !sameFailure(x, f)))
                  }
                />
                <span className="min-w-0 break-words">
                  {f.failure} <span className="font-mono text-xs text-muted-foreground">{f.service_id}</span>
                </span>
              </label>
            ))}
            <p className="text-xs text-muted-foreground">
              From the Services page, which shows the failures that have no runbook yet.
            </p>
          </fieldset>
        ) : null}
        {errors.scope ? (
          <p data-problem="" className="text-xs text-destructive">
            {errors.scope}
          </p>
        ) : null}
      </Part>

      <Part title="Trigger" description="What makes someone open this runbook. Fill in at least one of these.">
        <Field
          label="Alert names"
          htmlFor="rb-triggers"
          hint="One per line, as your monitoring tool names them. An incident with one of these alerts gets this runbook first."
        >
          <Textarea
            id="rb-triggers"
            className="min-h-16 font-mono text-[13px]"
            value={draft.triggers}
            onChange={(e) => set("triggers", e.target.value)}
            placeholder="PaymentDbPoolExhausted"
            aria-invalid={!!errors.trigger}
          />
        </Field>
        <Field label="When to use it" htmlFor="rb-trigger-note" hint="A threshold, or something a person notices.">
          <Input
            id="rb-trigger-note"
            value={draft.trigger_note}
            maxLength={500}
            onChange={(e) => set("trigger_note", e.target.value)}
            placeholder="e.g. Database connections above 90% for 5 minutes"
            aria-invalid={!!errors.trigger}
          />
        </Field>
        {errors.trigger ? (
          <p data-problem="" className="text-xs text-destructive">
            {errors.trigger}
          </p>
        ) : null}
      </Part>

      <RichPart
        id="rb-prerequisites"
        title="Prerequisites"
        optional
        description="Access and tools needed first, and where to get them."
        initial={draft.prerequisites}
        onChange={(v) => set("prerequisites", v)}
        placeholder="e.g. Read access to payment-db, and kubectl set up for production"
        error={errors.prerequisites}
        small
      />
      <Part
        title="Checks"
        optional
        description="Questions AegisFlow answers itself before the AI analysis, and when a responder presses Check again. It only reads data, and never changes anything."
      >
        {errors.checks && draft.checks.some(checkProblem) ? <p className="text-xs text-destructive">{errors.checks}</p> : null}
        {options.error ? (
          <p className="text-xs text-amber-700 dark:text-amber-300">
            Couldn&apos;t load the metrics and logs that are set up: {options.error}. You can still check deploys.
          </p>
        ) : null}
        <CheckEditor
          checks={draft.checks}
          onChange={(v) => set("checks", v)}
          options={options.data}
          services={known}
          showProblems={!!errors.checks}
        />
      </Part>
      <RichPart
        id="rb-body"
        title="Steps"
        description="After a command, say what you should see if it worked. Use a code block for commands: it gets a Copy button."
        initial={draft.body}
        onChange={(v) => set("body", v)}
        placeholder={STEPS_EXAMPLE}
        error={errors.body}
      >
        <div data-problem={errors.url ? "" : undefined}>
          <Field
            label="Link (optional)"
            htmlFor="rb-url"
            hint="The full guide somewhere else. The AI can't open it."
            error={errors.url}
          >
            <Input
              id="rb-url"
              type="url"
              value={draft.url}
              maxLength={1000}
              onChange={(e) => set("url", e.target.value)}
              placeholder="https://"
              aria-invalid={!!errors.url}
            />
          </Field>
        </div>
      </RichPart>
      <Part
        title="Recommended actions"
        optional
        description="Shown first on incidents this runbook fits. A responder still has to ask for one, and it still needs approval."
      >
        <fieldset className="space-y-1.5">
          <legend className="sr-only">Recommended actions</legend>
          {(["rollback", "restart"] as const).map((kind) => (
            <label key={kind} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={draft.actions.includes(kind)}
                onChange={(e) =>
                  set("actions", e.target.checked ? [...draft.actions, kind] : draft.actions.filter((a) => a !== kind))
                }
              />
              {ACTION_LABELS[kind]}
            </label>
          ))}
          <p className="text-xs text-muted-foreground">
            It appears only for services where an administrator allowed it (Settings › Actions).
          </p>
        </fieldset>
      </Part>
      <RichPart
        id="rb-rollback"
        title="Rollback plan"
        description="How to undo the steps if they make it worse."
        initial={draft.rollback}
        onChange={(v) => set("rollback", v)}
        placeholder={'If there is nothing to undo, write "Nothing to undo".'}
        error={errors.rollback}
        small
      />

      <Part title="Escalation path" optional description="Whoever is on call is shown for you, from the Schedule.">
        <Field label="Who else to call" htmlFor="rb-escalation">
          <Textarea
            id="rb-escalation"
            className="min-h-16"
            value={draft.escalation}
            maxLength={1000}
            onChange={(e) => set("escalation", e.target.value)}
            placeholder="e.g. If the bank's side is down, call their support line"
          />
        </Field>
      </Part>

      {error ? (
        <Alert tone="danger" title="Couldn't save the runbook">
          {error}
        </Alert>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" size="lg" className="px-4" disabled={saving}>
          {saving ? "Saving…" : runbook ? "Save changes" : "Save runbook"}
        </Button>
        <Link
          href={runbook ? `/runbooks/${runbook.id}` : "/runbooks"}
          className={buttonVariants({ variant: "outline", size: "lg", className: "px-4" })}
        >
          Cancel
        </Link>
      </div>
    </form>
  );
}

/** One box of the form. */
function Part({
  title,
  titleId,
  optional = false,
  description,
  children,
}: {
  title: string;
  titleId?: string;
  optional?: boolean;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-4 rounded-xl border bg-card p-6 shadow-xs">
      <div>
        <h2 className="font-semibold tracking-tight">
          <span id={titleId}>{title}</span>
          {optional ? <span className="ml-1.5 text-sm font-normal text-muted-foreground">(optional)</span> : null}
        </h2>
        {description ? <p className="mt-0.5 text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

/** A box that holds formatted text. */
function RichPart({
  id,
  title,
  optional,
  description,
  initial,
  onChange,
  placeholder,
  error,
  small,
  children,
}: {
  id: string;
  title: string;
  optional?: boolean;
  description: string;
  initial: string;
  onChange: (markdown: string) => void;
  placeholder: string;
  error?: string;
  small?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <Part title={title} titleId={`${id}-label`} optional={optional} description={description}>
      <div className="space-y-1.5" data-problem={error ? "" : undefined}>
        <RichTextEditor
          id={id}
          labelledBy={`${id}-label`}
          initial={initial}
          onChange={onChange}
          placeholder={placeholder}
          invalid={!!error}
          small={small}
        />
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
      </div>
      {children}
    </Part>
  );
}

function Choices({
  legend,
  hint,
  options,
  chosen,
  onChange,
  mono = false,
  children,
}: {
  legend: string;
  hint: string;
  options: readonly string[];
  chosen: string[];
  onChange: (chosen: string[]) => void;
  mono?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <fieldset className="space-y-1.5">
      <legend className="text-sm font-medium">{legend}</legend>
      <div className="flex max-h-44 flex-wrap gap-2 overflow-y-auto py-1">
        {options.map((o) => {
          const on = chosen.includes(o);
          return (
            <label
              key={o}
              className={cn(
                "flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-sm",
                mono && "font-mono text-xs",
                on ? "border-primary bg-accent text-accent-foreground" : "hover:bg-muted",
              )}
            >
              <input
                type="checkbox"
                checked={on}
                onChange={() => onChange(on ? chosen.filter((c) => c !== o) : [...chosen, o])}
              />
              {mono ? o : humanize(o)}
            </label>
          );
        })}
      </div>
      {children}
      <p className="text-xs text-muted-foreground">{hint}</p>
    </fieldset>
  );
}
