"use client";

import { useSearchParams } from "next/navigation";
import { Suspense } from "react";

import { RunbookForm, RunbookWriters } from "@/components/runbook-form";

export default function NewRunbookPage() {
  return (
    <RunbookWriters>
      <Suspense>
        <NewRunbook />
      </Suspense>
    </RunbookWriters>
  );
}

/** The Services page links here with the known failure to write one for. */
function NewRunbook() {
  const asked = useSearchParams();
  const service_id = asked.get("service");
  const failure = asked.get("failure");
  return <RunbookForm covering={service_id && failure ? { service_id, failure } : undefined} />;
}
