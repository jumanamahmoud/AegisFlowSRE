"use client";

import { useParams } from "next/navigation";

import { RunbookForm, RunbookWriters } from "@/components/runbook-form";
import { Alert } from "@/components/ui/field";
import { useAuth } from "@/lib/auth";
import { useQuery } from "@/lib/use-query";

export default function EditRunbookPage() {
  return (
    <RunbookWriters>
      <EditRunbook />
    </RunbookWriters>
  );
}

function EditRunbook() {
  const { id } = useParams<{ id: string }>();
  const { api } = useAuth();
  const runbook = useQuery(`runbook:${id}`, () => api.getRunbook(id));
  if (runbook.data) return <RunbookForm key={id} runbook={runbook.data} />;
  if (runbook.error)
    return (
      <Alert tone="danger" title="Couldn't load this runbook">
        {runbook.error}
      </Alert>
    );
  return (
    <p className="text-sm text-muted-foreground" role="status">
      Loading…
    </p>
  );
}
