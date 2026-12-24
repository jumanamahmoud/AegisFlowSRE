"use client";

// What really caused an incident and what fixed it (FR-12). Asked for when an
// incident is closed, and shown to people who meet a similar one later.

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Field, Textarea } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import type { Incident } from "@/lib/types";

export interface Resolution {
  root_cause: string;
  fix: string;
}

export function resolutionOf(incident: Pick<Incident, "root_cause" | "fix">): Resolution {
  return { root_cause: incident.root_cause ?? "", fix: incident.fix ?? "" };
}

/** Both are needed, and "." doesn't explain anything. */
export function resolutionReady(r: Resolution): boolean {
  return r.root_cause.trim().length >= 3 && r.fix.trim().length >= 3;
}

export function ResolutionFields({
  value,
  onChange,
  idPrefix,
  firstRef,
}: {
  value: Resolution;
  onChange: (value: Resolution) => void;
  idPrefix: string;
  firstRef?: React.RefObject<HTMLTextAreaElement | null>;
}) {
  return (
    <div className="space-y-3 text-foreground">
      <Field label="What caused it?" htmlFor={`${idPrefix}-cause`} hint="The real cause, even if the AI said something else.">
        <Textarea
          ref={firstRef}
          id={`${idPrefix}-cause`}
          className="min-h-20"
          maxLength={2000}
          value={value.root_cause}
          onChange={(e) => onChange({ ...value, root_cause: e.target.value })}
          placeholder="e.g. v2.5.0 opened a new database connection for every request"
        />
      </Field>
      <Field label="What fixed it?" htmlFor={`${idPrefix}-fix`} hint="For a false alarm, say that nothing needed fixing.">
        <Textarea
          id={`${idPrefix}-fix`}
          className="min-h-20"
          maxLength={2000}
          value={value.fix}
          onChange={(e) => onChange({ ...value, fix: e.target.value })}
          placeholder="e.g. Rolled back to v2.4.1, then raised the pool size"
        />
      </Field>
    </div>
  );
}

/** Shown once an incident reaches Review, or as soon as something is written. */
export function ResolutionCard({
  incident,
  canEdit,
  onChanged,
}: {
  incident: Incident;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const { api } = useAuth();
  const [draft, setDraft] = useState<Resolution | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recorded = !!(incident.root_cause && incident.fix);
  const finished = incident.status === "resolved" || incident.status === "closed";
  if (!recorded && !finished) return null;

  async function save() {
    if (!draft) return;
    setSaving(true);
    setError(null);
    try {
      await api.recordResolution(incident.id, { root_cause: draft.root_cause.trim(), fix: draft.fix.trim() });
      setDraft(null);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't save the cause and fix.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card aria-label="Cause and fix">
      <CardHeader
        title="Cause and fix"
        description={
          recorded && incident.resolution_recorded_at
            ? `Written by ${incident.resolution_recorded_by ?? "a responder"} on ${formatDateTime(incident.resolution_recorded_at)}`
            : "Shown to people who meet a similar incident later"
        }
        action={
          canEdit && !draft ? (
            <Button variant="outline" size="sm" onClick={() => setDraft(resolutionOf(incident))}>
              {recorded ? "Edit" : "Write it down"}
            </Button>
          ) : null
        }
      />
      <CardBody>
        {draft ? (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <ResolutionFields value={draft} onChange={setDraft} idPrefix="resolution" />
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <div className="flex gap-2">
              <Button type="submit" disabled={saving || !resolutionReady(draft)}>
                {saving ? "Saving…" : "Save"}
              </Button>
              <Button type="button" variant="outline" disabled={saving} onClick={() => setDraft(null)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : recorded ? (
          <CauseAndFix cause={incident.root_cause!} fix={incident.fix!} />
        ) : (
          <p className="text-sm text-muted-foreground">
            {incident.status === "closed"
              ? "Nobody wrote down what caused this incident or what fixed it."
              : "Not written down yet. Both are needed to close the incident."}
          </p>
        )}
      </CardBody>
    </Card>
  );
}

export function CauseAndFix({ cause, fix }: { cause: string; fix: string }) {
  return (
    <dl className="space-y-2 text-sm">
      <div>
        <dt className="text-xs font-semibold text-muted-foreground">Cause</dt>
        <dd className="break-words whitespace-pre-line">{cause}</dd>
      </div>
      <div>
        <dt className="text-xs font-semibold text-muted-foreground">Fix</dt>
        <dd className="break-words whitespace-pre-line">{fix}</dd>
      </div>
    </dl>
  );
}
