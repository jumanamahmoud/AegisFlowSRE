import { Loader2 } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { ANALYSIS_LABELS, STATUS_LABELS, analysisInProgress, humanize, severityTone, statusTone } from "@/lib/format";
import type { AnalysisStatus, IncidentStatus } from "@/lib/types";

export function StatusBadge({ status }: { status: IncidentStatus }) {
  return <Badge tone={statusTone(status)}>{STATUS_LABELS[status] ?? humanize(status)}</Badge>;
}

export function SeverityBadge({ severity }: { severity: string | null }) {
  if (!severity) return <Badge>Severity pending</Badge>;
  return <Badge tone={severityTone(severity)}>{humanize(severity)}</Badge>;
}

export function AnalysisBadge({ status }: { status: AnalysisStatus }) {
  const tone = status === "failed" ? "danger" : status === "completed" ? "success" : analysisInProgress(status) ? "info" : "neutral";
  return (
    <Badge tone={tone}>
      {analysisInProgress(status) ? <Loader2 className="size-3 animate-spin" aria-hidden /> : null}
      {ANALYSIS_LABELS[status] ?? humanize(status)}
    </Badge>
  );
}

export function ReviewBadge() {
  return (
    <span title="The quick triage wasn't sure about the category or severity, so a person should check them.">
      <Badge tone="warning">Needs review</Badge>
    </span>
  );
}
