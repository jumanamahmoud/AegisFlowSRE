"use client";

// Test incidents would spoil the reports (FR-27), so a responder can leave one out.

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type { Incident } from "@/lib/types";

export function LeaveOutButton({
  incidentId,
  name,
  leftOut,
  onChanged,
}: {
  incidentId: string;
  /** For screen readers, where the button is one of many. */
  name?: string;
  leftOut: boolean;
  onChanged: () => void;
}) {
  const { api } = useAuth();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = leftOut ? "Count it again" : "Leave out";

  async function change() {
    setSaving(true);
    setError(null);
    try {
      await api.leaveOutOfReports(incidentId, !leftOut);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't save the change.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <Button size="sm" variant="outline" disabled={saving} aria-label={name ? `${label}: ${name}` : undefined} onClick={() => void change()}>
        {label}
      </Button>
      {error ? (
        <p role="alert" className="mt-1 text-xs whitespace-normal text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** On the incident: whether it counts. Someone who can't change it only sees it when it doesn't. */
export function IncidentInReports({
  incident,
  canChange,
  onChanged,
}: {
  incident: Pick<Incident, "id" | "left_out_of_reports">;
  canChange: boolean;
  onChanged: () => void;
}) {
  const leftOut = !!incident.left_out_of_reports;
  if (!canChange && !leftOut) return null;
  return (
    <Card aria-label="Reports">
      <CardHeader
        title="Reports"
        description={leftOut ? "This incident is left out of the reports." : "This incident counts in the reports. Leave it out if it was only a test."}
      />
      <CardBody>{canChange ? <LeaveOutButton incidentId={incident.id} leftOut={leftOut} onChanged={onChanged} /> : null}</CardBody>
    </Card>
  );
}
