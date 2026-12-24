"use client";

// "Was the AI's cause right?" under the AI analysis (FR-28). Responders answer,
// at any time, also once the incident is closed; everyone sees the answers.

import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Textarea } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth, useMe, worksIncidents } from "@/lib/auth";
import { VERDICT_LABELS, VERDICT_TONES } from "@/lib/format";
import type { Verdict } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

const VERDICTS: Verdict[] = ["right", "partly", "wrong"];

export function AnalysisFeedbackControl({
  incidentId,
  analysisId,
  onGiven,
}: {
  incidentId: string;
  analysisId: string;
  onGiven?: () => void;
}) {
  const { api } = useAuth();
  const me = useMe();
  const feedback = useQuery(`feedback:${incidentId}:${analysisId}`, () => api.incidentFeedback(incidentId));
  /** What is being typed; null shows the saved comment. */
  const [comment, setComment] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rows = (feedback.data ?? []).filter((f) => f.analysis_id === analysisId);
  const canRate = worksIncidents(me);
  const mine = rows.find((f) => f.user_id === me.user_id);
  const others = rows.filter((f) => f !== mine || !canRate);
  if (!canRate && !others.length) return null;

  const text = comment ?? mine?.comment ?? "";

  async function give(verdict: Verdict) {
    setSaving(true);
    setError(null);
    try {
      await api.giveFeedback(incidentId, analysisId, verdict, text);
      await feedback.refresh();
      setComment(null);
      onGiven?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't save your answer.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="Feedback on the AI analysis" className="mt-4 space-y-3 border-t pt-4">
      {canRate ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-medium">Was the AI&apos;s cause right?</p>
            {VERDICTS.map((v) => (
              <Button
                key={v}
                size="sm"
                variant={mine?.verdict === v ? "default" : "outline"}
                aria-pressed={mine?.verdict === v}
                disabled={saving || (!feedback.data && !feedback.error)}
                onClick={() => void give(v)}
              >
                {VERDICT_LABELS[v]}
              </Button>
            ))}
          </div>
          {mine ? (
            <div className="space-y-2">
              <Field label="What was right or wrong about it?" htmlFor="ai-feedback-comment" hint="Optional">
                <Textarea
                  id="ai-feedback-comment"
                  className="min-h-16"
                  maxLength={1000}
                  value={text}
                  onChange={(e) => setComment(e.target.value)}
                />
              </Field>
              {comment !== null && comment.trim() !== (mine.comment ?? "") ? (
                <Button size="sm" disabled={saving} onClick={() => void give(mine.verdict)}>
                  {saving ? "Saving…" : "Save comment"}
                </Button>
              ) : null}
            </div>
          ) : null}
          {error || feedback.error ? (
            <p role="alert" className="text-xs text-destructive">
              {error ?? feedback.error}
            </p>
          ) : null}
        </>
      ) : null}
      {others.length ? (
        <ul className="space-y-1.5 text-sm" aria-label="Answers">
          {others.map((f) => (
            <li key={f.user_id} className="break-words">
              <Badge tone={VERDICT_TONES[f.verdict]}>{VERDICT_LABELS[f.verdict]}</Badge>{" "}
              <span className="text-muted-foreground">{f.user_email ?? "A responder"}</span>
              {f.comment ? <>: {f.comment}</> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
