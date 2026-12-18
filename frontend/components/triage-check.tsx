"use client";

// Check or correct an incident's triage (FR-14, FR-44). Responders and admins
// can set the category and severity by hand; the change is recorded on the
// timeline, kept by later analyses, and completes a pending review. When the
// incident is waiting for review and the triage looks right, "Confirm" marks
// it checked without changing anything.

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Field, Select, Textarea } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { formatDateTime, humanize } from "@/lib/format";
import { CATEGORIES, SEVERITIES, type Category, type Incident, type Severity } from "@/lib/types";

export function TriageCheck({
  incident,
  onChanged,
}: {
  incident: Incident;
  onChanged: (updated: Incident) => void;
}) {
  const { api } = useAuth();
  const me = useMe();
  const review = incident.needs_review;
  const [opened, setOpened] = useState(false);
  const open = opened;
  const [category, setCategory] = useState(incident.incident_category ?? "");
  const [severity, setSeverity] = useState(incident.severity ?? "");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Follow the incident when it changes underneath (a new analysis, another person).
  const current = `${incident.incident_category}|${incident.severity}`;
  const [shown, setShown] = useState(current);
  if (shown !== current) {
    setShown(current);
    setCategory(incident.incident_category ?? "");
    setSeverity(incident.severity ?? "");
  }

  const corrected = incident.triage_corrected_at ? (
    <p className="text-xs text-muted-foreground">
      Set by {incident.triage_corrected_by ?? "a person"} on {formatDateTime(incident.triage_corrected_at)}. New
      analyses keep this.
    </p>
  ) : null;

  if (!hasRole(me, "responder") || incident.status === "closed" || !incident.incident_category) {
    return corrected;
  }

  const changedCategory = category && category !== incident.incident_category;
  const changedSeverity = severity && severity !== incident.severity;
  const changed = Boolean(changedCategory || changedSeverity);

  async function save(confirmOnly = false) {
    setSaving(true);
    setError(null);
    try {
      const updated = changed && !confirmOnly
        ? await api.correctTriage(incident.id, {
            incident_category: changedCategory ? (category as Category) : undefined,
            severity: changedSeverity ? (severity as Severity) : undefined,
            note,
          })
        : await api.completeReview(incident.id, note);
      setNote("");
      setOpened(false);
      onChanged(updated);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't save the triage.");
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <div className="space-y-2">
        {corrected}
        {error && review ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {review ? (
            <Button variant="outline" size="lg" disabled={saving} onClick={() => void save(true)}>
              {saving ? "Saving…" : "Confirm triage"}
            </Button>
          ) : null}
          <Button variant="ghost" size="lg" className="text-muted-foreground" disabled={saving} onClick={() => setOpened(true)}>
            Correct category or severity
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="space-y-3 pt-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {corrected}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Category" htmlFor="triage-category">
          <Select id="triage-category" value={category} onChange={(e) => setCategory(e.target.value)} disabled={saving}>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {humanize(c)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Severity" htmlFor="triage-severity">
          <Select id="triage-severity" value={severity} onChange={(e) => setSeverity(e.target.value)} disabled={saving}>
            {SEVERITIES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <Field label="Note (optional)" htmlFor="triage-note" hint="Why, in a few words. It is saved on the timeline.">
        <Textarea
          id="triage-note"
          className="min-h-16"
          maxLength={2000}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          disabled={saving}
        />
      </Field>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="lg" disabled={saving || (!changed && !review)}>
          {saving ? "Saving…" : changed ? "Save correction" : "Confirm it's right"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={saving}
          onClick={() => {
            setOpened(false);
            setError(null);
            setCategory(incident.incident_category ?? "");
            setSeverity(incident.severity ?? "");
          }}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
