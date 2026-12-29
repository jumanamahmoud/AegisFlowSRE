"use client";

// The written part of a postmortem (FR-26): drafted by the AI or by hand,
// changed by any responder, published by the one working on the incident.

import { useState } from "react";

import { Markdown } from "@/components/markdown";
import { RichTextEditor } from "@/components/rich-text-editor";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Textarea } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import type { Incident, Postmortem, PostmortemSections } from "@/lib/types";

const PARTS: { key: keyof PostmortemSections; title: string; hint: string; needed?: boolean; plain?: boolean }[] = [
  { key: "summary", title: "What happened", hint: "In a few sentences, for someone who wasn't there.", needed: true },
  { key: "root_cause", title: "Cause", hint: "The real cause, even if the AI said something else.", needed: true, plain: true },
  { key: "fix", title: "Fix", hint: "For a false alarm, say that nothing needed fixing.", needed: true, plain: true },
  { key: "impact", title: "Impact", hint: "Who and what was affected, and for how long.", needed: true },
  { key: "timeline", title: "Timeline", hint: "The moments that mattered." },
  { key: "went_well", title: "What went well", hint: "What helped." },
  { key: "improve", title: "What to improve", hint: "What slowed you down or was missing. No blame." },
];
const EMPTY: PostmortemSections = { summary: "", impact: "", timeline: "", root_cause: "", fix: "", went_well: "", improve: "" };

function sectionsOf(p: PostmortemSections): PostmortemSections {
  return Object.fromEntries(PARTS.map(({ key }) => [key, p[key]])) as unknown as PostmortemSections;
}

export function PostmortemText({
  incident,
  postmortem,
  canWrite,
  canPublish,
  onEditing,
  onChanged,
}: {
  incident: Pick<Incident, "id" | "root_cause" | "fix">;
  postmortem: Postmortem | null;
  /** Any responder, until it is published. */
  canWrite: boolean;
  /** The responder working on the incident, who can also correct it afterwards. */
  canPublish: boolean;
  /** Text that isn't saved can't be published. */
  onEditing: (editing: boolean) => void;
  onChanged: () => void;
}) {
  const { api } = useAuth();
  /** What is being written, and the version it started from. */
  const [form, setForm] = useState<{ sections: PostmortemSections; version: number } | null>(null);
  const [busy, setBusy] = useState<"draft" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(false);
  const published = postmortem?.status === "published";
  const mayEdit = published ? canPublish : canWrite;

  function edit(value: typeof form) {
    setForm(value);
    onEditing(!!value);
  }
  async function run(kind: "draft" | "save", work: () => Promise<unknown>) {
    setBusy(kind);
    setError(null);
    try {
      await work();
      edit(null);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't save the postmortem.");
    } finally {
      setBusy(null);
    }
  }
  const draft = () => void run("draft", () => api.draftPostmortem(incident.id, postmortem?.version ?? 0));

  if (form)
    return (
      <form
        aria-label="Postmortem text"
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          void run("save", () => api.savePostmortem(incident.id, form.sections, form.version));
        }}
      >
        {PARTS.map(({ key, title, hint, needed, plain }) => {
          const set = (text: string) => setForm((f) => f && { ...f, sections: { ...f.sections, [key]: text } });
          const label = needed ? title : `${title} (optional)`;
          return plain ? (
            <Field key={key} label={label} htmlFor={`pm-${key}`} hint={hint}>
              <Textarea id={`pm-${key}`} className="min-h-20" maxLength={2000} value={form.sections[key]} onChange={(e) => set(e.target.value)} />
            </Field>
          ) : (
            <div key={key} className="space-y-1.5">
              <span id={`pm-${key}-label`} className="block text-sm font-medium">
                {label}
              </span>
              <RichTextEditor id={`pm-${key}`} labelledBy={`pm-${key}-label`} initial={form.sections[key]} onChange={set} small />
              <p className="text-xs text-muted-foreground">{hint}</p>
            </div>
          );
        })}
        {error ? <Alert tone="danger">{error}</Alert> : null}
        <div className="flex gap-2">
          <Button type="submit" disabled={!!busy}>
            {busy ? "Saving…" : published ? "Save correction" : "Save draft"}
          </Button>
          <Button type="button" variant="outline" disabled={!!busy} onClick={() => edit(null)}>
            Cancel
          </Button>
        </div>
      </form>
    );

  if (!postmortem)
    return (
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Not written yet. The AI can write a first draft from what was recorded, for you to check and change.
        </p>
        {error ? <Alert tone="danger">{error}</Alert> : null}
        {canWrite ? (
          <div className="flex flex-wrap gap-2">
            <Button disabled={!!busy} onClick={draft}>
              {busy ? "Drafting…" : "Draft with AI"}
            </Button>
            <Button
              variant="outline"
              disabled={!!busy}
              onClick={() =>
                edit({ sections: { ...EMPTY, root_cause: incident.root_cause ?? "", fix: incident.fix ?? "" }, version: 0 })
              }
            >
              Write it myself
            </Button>
          </div>
        ) : null}
      </div>
    );

  return (
    <div className="space-y-5">
      {!published && postmortem.missing.length ? (
        <Alert tone="warning" title="Not ready to publish">
          Still to write: {postmortem.missing.join(", ")}.
        </Alert>
      ) : null}
      {PARTS.filter(({ key, needed }) => needed || postmortem[key]).map(({ key, title, plain }) => (
        <section key={key} aria-label={title} className="space-y-1.5">
          <h3 className="text-sm font-semibold">{title}</h3>
          {!postmortem[key] ? (
            <p className="text-sm text-muted-foreground">Not written yet.</p>
          ) : plain ? (
            <p className="text-sm leading-relaxed break-words whitespace-pre-line">{postmortem[key]}</p>
          ) : (
            <Markdown>{postmortem[key]}</Markdown>
          )}
        </section>
      ))}
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
        <p className="text-xs text-muted-foreground">
          {postmortem.drafted_by_model ? "First drafted by the AI. " : ""}Last changed by {postmortem.updated_by},{" "}
          {formatDateTime(postmortem.updated_at)}
        </p>
        {mayEdit ? (
          <div className="flex gap-2">
            {published ? null : (
              <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setAgain(true)}>
                {busy === "draft" ? "Drafting…" : "Draft again"}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={!!busy}
              onClick={() => edit({ sections: sectionsOf(postmortem), version: postmortem.version })}
            >
              {published ? "Correct it" : "Edit"}
            </Button>
          </div>
        ) : null}
      </div>
      <ConfirmDialog
        open={again}
        title="Write a new draft?"
        confirmLabel="Replace the draft"
        destructive
        onCancel={() => setAgain(false)}
        onConfirm={() => {
          setAgain(false);
          draft();
        }}
      >
        The AI writes it again from what was recorded. Everything in the current draft is replaced.
      </ConfirmDialog>
    </div>
  );
}
