"use client";

// Below a runbook: exactly what the AI is given of it, and what it said
// before each edit. Both load only when opened.

import { useState } from "react";

import { RunbookSections, runbookScope } from "@/components/knowledge";
import { useAuth } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import type { Runbook } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

function Fold({ title, children }: { title: string; children: React.ReactNode }) {
  const [opened, setOpened] = useState(false);
  return (
    <details className="rounded-xl border bg-card px-6 py-4 shadow-xs" onToggle={(e) => e.currentTarget.open && setOpened(true)}>
      <summary className="cursor-pointer font-semibold">{title}</summary>
      {opened ? <div className="mt-3 space-y-3">{children}</div> : null}
    </details>
  );
}

function Waiting({ error }: { error: string | null }) {
  return error ? (
    <p role="alert" className="text-sm text-destructive">
      {error}
    </p>
  ) : (
    <p role="status" className="text-sm text-muted-foreground">
      Loading…
    </p>
  );
}

export function WhatTheAiSees({ runbook }: { runbook: Runbook }) {
  return (
    <Fold title="What the AI sees">
      <AiText runbook={runbook} />
    </Fold>
  );
}

function AiText({ runbook }: { runbook: Runbook }) {
  const { api } = useAuth();
  const view = useQuery(`runbook-ai:${runbook.id}:${runbook.version}`, () => api.runbookAiView(runbook.id));
  return (
    <>
      <p className="text-sm text-muted-foreground">
        AegisFlow writes this from the form, so there is only one runbook to keep up to date. On an incident, each check
        has its answer. Long parts are shortened, and passwords and keys are removed.
      </p>
      {view.data ? (
        <pre
          tabIndex={0}
          aria-label="The runbook as the AI gets it"
          className="max-h-96 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs whitespace-pre-wrap wrap-anywhere"
        >
          {view.data.text}
        </pre>
      ) : (
        <Waiting error={view.error} />
      )}
    </>
  );
}

export function EarlierVersions({ runbook, nameOf }: { runbook: Runbook; nameOf: (email: string) => string }) {
  if (runbook.version < 2) return null;
  return (
    <Fold title={`Earlier versions (${runbook.version - 1})`}>
      <Versions runbook={runbook} nameOf={nameOf} />
    </Fold>
  );
}

function Versions({ runbook, nameOf }: { runbook: Runbook; nameOf: (email: string) => string }) {
  const { api } = useAuth();
  const versions = useQuery(`runbook-versions:${runbook.id}:${runbook.version}`, () => api.runbookVersions(runbook.id));
  if (!versions.data) return <Waiting error={versions.error} />;
  return versions.data.map((v) => {
    const then: Runbook = { ...runbook, ...v.content };
    return (
      <details key={v.version} className="rounded-lg border px-4 py-3">
        <summary className="cursor-pointer text-sm">
          Version {v.version}, saved by {nameOf(v.saved_by)} on {formatDateTime(v.saved_at)}
        </summary>
        <div className="mt-3 space-y-3">
          <p className="font-semibold">{then.title}</p>
          <p className="font-mono text-xs text-muted-foreground">{runbookScope(then)}</p>
          <RunbookSections runbook={then} />
        </div>
      </details>
    );
  });
}
