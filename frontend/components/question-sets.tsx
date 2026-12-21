"use client";

import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type { Tone } from "@/lib/format";
import { fieldLabel } from "@/lib/questions";
import type { QuestionSetStatus, WordingChange } from "@/lib/types";

const STATUS: Record<QuestionSetStatus, { label: string; tone: Tone }> = {
  "built-in": { label: "Built-in", tone: "neutral" },
  draft: { label: "Draft", tone: "warning" },
  approved: { label: "Approved", tone: "info" },
  active: { label: "Active", tone: "success" },
  retired: { label: "Retired", tone: "neutral" },
  rejected: { label: "Rejected", tone: "danger" },
};

export function QuestionSetBadge({ status, active }: { status: QuestionSetStatus; active: boolean }) {
  return (
    <span className="inline-flex gap-1.5">
      {status === "active" ? null : <Badge tone={STATUS[status].tone}>{STATUS[status].label}</Badge>}
      {active ? <Badge tone="success">Active</Badge> : null}
    </span>
  );
}

/** Before and after for every field whose wording differs. */
export function WordingDiff({ changes, emptyText }: { changes: WordingChange[]; emptyText: string }) {
  if (!changes.length) return <p className="text-sm text-muted-foreground">{emptyText}</p>;
  return (
    <ul className="space-y-4">
      {changes.map((c) => (
        <li key={c.field} className="text-sm">
          <p className="font-medium">{fieldLabel(c.field)}</p>
          <p className="mt-1 rounded-md bg-red-50 px-3 py-2 break-words text-red-900 dark:bg-red-950/50 dark:text-red-100">
            <span className="sr-only">Before: </span>
            <del className="no-underline">
              <span aria-hidden>− </span>
              {c.before}
            </del>
          </p>
          <p className="mt-1 rounded-md bg-emerald-50 px-3 py-2 break-words text-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-100">
            <span className="sr-only">After: </span>
            <ins className="no-underline">
              <span aria-hidden>+ </span>
              {c.after}
            </ins>
          </p>
        </li>
      ))}
    </ul>
  );
}

/** A list of problems from the backend ({message, errors}). */
export function ProblemAlert({ title, message, errors }: { title: string; message: string; errors: string[] }) {
  return (
    <Alert tone="danger" title={title}>
      <p>{message}</p>
      {errors.length ? (
        <ul className="mt-1 list-disc space-y-0.5 pl-5">
          {errors.map((e) => (
            <li key={e} className="break-words">
              {e}
            </li>
          ))}
        </ul>
      ) : null}
    </Alert>
  );
}

/** "Back to built-in": one click and one confirmation. Admins only (the caller checks). */
export function RollbackButton({
  activeVersion,
  onDone,
  variant = "destructive",
}: {
  activeVersion: number;
  onDone: () => void;
  variant?: "destructive" | "outline";
}) {
  const { api } = useAuth();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (activeVersion === 0) return null;

  async function rollBack() {
    setConfirming(false);
    setBusy(true);
    setError(null);
    try {
      await api.activateQuestionSet(0);
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't roll back. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex flex-col items-end gap-1">
      <Button variant={variant} disabled={busy} onClick={() => setConfirming(true)}>
        {busy ? "Rolling back…" : "Roll back to built-in"}
      </Button>
      {error ? (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      ) : null}
      <ConfirmDialog
        open={confirming}
        title="Roll back to the built-in questions?"
        confirmLabel="Roll back"
        destructive
        onConfirm={() => void rollBack()}
        onCancel={() => setConfirming(false)}
      >
        New alerts are triaged with version 0 instead of version {activeVersion}. Version {activeVersion} is kept and can
        be activated again.
      </ConfirmDialog>
    </span>
  );
}
