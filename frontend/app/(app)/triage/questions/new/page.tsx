"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";

import { AdminOnly } from "@/components/admin-only";
import { QuestionEditor } from "@/components/question-editor";
import { Alert } from "@/components/ui/field";
import { useAuth } from "@/lib/auth";
import { versionLabel } from "@/lib/questions";
import { useQuery } from "@/lib/use-query";

export default function NewQuestionSetPage() {
  return (
    <AdminOnly>
      <Suspense>
        <NewQuestionSet />
      </Suspense>
    </AdminOnly>
  );
}

function NewQuestionSet() {
  const { api } = useAuth();
  const params = useSearchParams();
  const requested = params.get("from");
  const from = requested && /^\d+$/.test(requested) ? Number(requested) : 0;
  // From "Write it yourself" in triage setup: tie the new version to that profile.
  const profile = params.get("profile");
  const source = useQuery(`question-set:${from}`, () =>
    api.getQuestionSet(from),
  );
  const builtin = useQuery("question-set:0", () => api.getQuestionSet(0));
  const error = source.error ?? builtin.error;

  return (
    <div className="space-y-5">
      <Link
        href="/triage/questions"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden />
        All versions
      </Link>
      <div>
        <h1 className="text-3xl font-bold tracking-tight">
          {from
            ? `Copy of ${versionLabel(from).toLowerCase()}`
            : "New question set"}
        </h1>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Saving makes a draft; triage doesn&apos;t change until a draft has
          passed calibration, been approved and been activated.
        </p>
      </div>
      {source.data && builtin.data ? (
        <QuestionEditor
          key={from}
          source={source.data}
          builtin={builtin.data}
          requestedProfile={profile}
          blank={from === 0}
        />
      ) : error ? (
        <Alert tone="danger" title="Couldn't load the wording">
          {error}
        </Alert>
      ) : (
        <p
          className="py-10 text-center text-sm text-muted-foreground"
          role="status"
        >
          Loading wording…
        </p>
      )}
    </div>
  );
}
