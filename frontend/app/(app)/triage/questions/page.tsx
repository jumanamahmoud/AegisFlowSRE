"use client";

import { Plus } from "lucide-react";
import Link from "next/link";

import { QuestionSetBadge, RollbackButton } from "@/components/question-sets";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert } from "@/components/ui/field";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import { calibrationRunning, versionLabel } from "@/lib/questions";
import type { QuestionSetSummary, TriagePolicy } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

export default function QuestionSetsPage() {
  const { api } = useAuth();
  const me = useMe();
  const admin = hasRole(me, "admin");
  const sets = useQuery("question-sets", () => api.listQuestionSets(), {
    intervalMs: (d) => (d?.versions.some((v) => calibrationRunning(v)) ? 5_000 : null),
  });
  const data = sets.data;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Triage questions</h1>
          <p className="max-w-2xl text-sm text-muted-foreground">
            The wording used to rate every alert. A new version must pass calibration and be approved before it can be
            activated.
          </p>
        </div>
        {admin && data ? (
          <div className="flex flex-wrap items-start gap-2">
            <RollbackButton activeVersion={data.active_version} onDone={() => void sets.refresh()} />
            <Link href="/triage/questions/new" className={buttonVariants()}>
              <Plus aria-hidden />
              New version
            </Link>
          </div>
        ) : null}
      </div>

      {sets.error ? (
        <Alert tone="danger" title="Couldn't load the question sets">
          {sets.error}
        </Alert>
      ) : null}

      {!data ? (
        sets.error ? null : (
          <p className="py-10 text-center text-sm text-muted-foreground" role="status">
            Loading versions…
          </p>
        )
      ) : (
        <>
          <Policy policy={data.policy} activeVersion={data.active_version} />
          <Card>
            <CardHeader title="Versions" description="Newest first" />
            <CardBody className="py-1">
              <ul className="divide-y">
                {data.versions.map((v) => (
                  <li key={v.version} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3">
                    <div className="min-w-0">
                      <span className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`/triage/questions/${v.version}`}
                          className="font-medium underline-offset-4 hover:underline"
                        >
                          {versionLabel(v.version)}
                        </Link>
                        <QuestionSetBadge status={v.status} active={v.active} />
                      </span>
                      {v.rationale ? (
                        <p className="mt-0.5 text-sm break-words text-muted-foreground">{v.rationale}</p>
                      ) : null}
                      {v.created_at ? (
                        <p className="text-xs text-muted-foreground">
                          {formatDateTime(v.created_at)} · {v.created_by}
                          {v.drafted_by_model ? ` · drafted by ${v.drafted_by_model}` : " · written by hand"}
                        </p>
                      ) : null}
                    </div>
                    <span className="text-sm text-muted-foreground">{calibrationText(v)}</span>
                  </li>
                ))}
              </ul>
            </CardBody>
          </Card>
        </>
      )}
    </div>
  );
}

function calibrationText(v: QuestionSetSummary): string {
  if (v.version === 0) return "Reference version";
  const cal = v.calibration;
  if (!cal?.status) return "Not calibrated";
  if (cal.status === "running") return calibrationRunning(v) ? "Calibrating…" : "Calibration stopped";
  if (cal.status === "failed") return "Calibration failed";
  return cal.gate?.passed ? "Passed the gate" : "Didn't pass the gate";
}

function Policy({ policy, activeVersion }: { policy: TriagePolicy; activeVersion: number }) {
  return (
    <p className="text-sm text-muted-foreground">
      In use: <strong className="font-medium text-foreground">{versionLabel(activeVersion)}</strong>, with the AI run at
      severity {policy.severity_threshold} or higher, or an escalation score of{" "}
      <strong className="font-medium text-foreground">{policy.escalation_threshold}</strong> or higher.
    </p>
  );
}
