"use client";

import { Plus } from "lucide-react";
import Link from "next/link";

import { QuestionSetBadge, RollbackButton } from "@/components/question-sets";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert } from "@/components/ui/field";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { formatDate } from "@/lib/format";
import {
  calibrationRunning,
  calibrationText,
  versionLabel,
} from "@/lib/questions";
import type { QuestionSetList, TriagePolicy } from "@/lib/types";
import { useQuery } from "@/lib/use-query";
import { AdminOnly } from "@/components/admin-only";

export default function QuestionSetsPage() {
  // Triage setup is an administrator's job (and the backend refuses everyone else).
  return (
    <AdminOnly>
      <QuestionSets />
    </AdminOnly>
  );
}

function QuestionSets() {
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
          <h1 className="text-3xl font-bold tracking-tight">Triage questions</h1>
          <p className="max-w-2xl text-sm text-muted-foreground">
            The questions the quick triage uses to rate every alert. A new question set must pass calibration and be
            approved before it can be activated.
          </p>
          {admin ? (
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
              To draft questions for your own system, start from its profile in{" "}
              <Link href="/triage/profiles" className="text-foreground underline underline-offset-4">
                Triage setup
              </Link>
              .
            </p>
          ) : null}
        </div>
        {admin && data ? (
          <div className="flex flex-wrap items-start gap-2">
            <RollbackButton activeVersion={data.active_version} onDone={() => void sets.refresh()} />
            <Link href="/triage/questions/new" className={buttonVariants()}>
              <Plus aria-hidden />
              New question set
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
          <OlderProfileWarning data={data} admin={admin} />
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
                      {v.rationale ? <p className="mt-0.5 text-sm break-words">{v.rationale}</p> : null}
                      {v.created_at ? (
                        <p className="text-xs text-muted-foreground">{formatDate(v.created_at)}</p>
                      ) : null}
                      {v.profile_id ? (
                        <p className="text-xs">
                          System profile:{" "}
                          <Link
                            href={`/triage/profiles/${v.profile_id}`}
                            className="font-medium underline underline-offset-4"
                          >
                            {v.profile_name ?? "System profile"}
                            {v.profile_label ? ` (${v.profile_label})` : ""}
                          </Link>
                        </p>
                      ) : null}
                      {v.approved_by ? (
                        <p className="text-xs text-muted-foreground/80 italic">Approved by {v.approved_by}</p>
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

function Policy({ policy, activeVersion }: { policy: TriagePolicy; activeVersion: number }) {
  return (
    <p className="text-sm text-muted-foreground">
      In use: <strong className="font-medium text-foreground">{versionLabel(activeVersion)}</strong>, with the AI run at
      severity {policy.severity_threshold} or higher, or an escalation score of{" "}
      <strong className="font-medium text-foreground">{policy.escalation_threshold}</strong> or higher.
    </p>
  );
}

/** The live questions were made from a profile that's no longer the one in the service map. */
function OlderProfileWarning({
  data,
  admin,
}: {
  data: QuestionSetList;
  admin: boolean;
}) {
  const live = data.versions.find((v) => v.active);
  if (
    !live?.profile_id ||
    !data.current_profile_id ||
    live.profile_id === data.current_profile_id
  )
    return null;
  return (
    <Alert tone="warning" title="The live questions come from an older profile">
      {versionLabel(live.version)} was made from{" "}
      {live.profile_name
        ? `an older ${live.profile_name} profile${live.profile_label ? ` (“${live.profile_label}”)` : ""}`
        : "an older profile"}
      , but the service map now holds the current one. Triage uses the
      map&apos;s services and facts, so ratings may differ from what its
      calibration showed.
      {admin ? (
        <>
          {" "}
          Draft and activate a version from the current profile in{" "}
          <Link
            href="/triage/profiles"
            className="underline underline-offset-4"
          >
            Triage setup
          </Link>
          , or upload the older profile again.
        </>
      ) : null}
    </Alert>
  );
}
