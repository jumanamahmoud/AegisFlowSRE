"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";

import { AdminOnly } from "@/components/admin-only";
import { QuestionEditor } from "@/components/question-editor";
import { Alert } from "@/components/ui/field";
import { useAuth } from "@/lib/auth";
import { originText, versionLabel } from "@/lib/questions";
import { useQuery } from "@/lib/use-query";

export default function EditQuestionSetPage() {
  return (
    <AdminOnly>
      <EditQuestionSet />
    </AdminOnly>
  );
}

function EditQuestionSet() {
  const { api } = useAuth();
  const params = useParams<{ version: string }>();
  const version = /^\d+$/.test(params.version ?? "") ? Number(params.version) : NaN;
  const source = useQuery(`question-set:${version}`, () => api.getQuestionSet(version), {
    enabled: Number.isFinite(version),
  });
  const builtin = useQuery("question-set:0", () => api.getQuestionSet(0));
  const error = source.error ?? builtin.error;
  const set = source.data;

  return (
    <div className="space-y-5">
      <Link
        href={`/triage/questions/${params.version}`}
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden />
        Back to {Number.isFinite(version) ? versionLabel(version) : "the version"}
      </Link>
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">
          Edit {Number.isFinite(version) ? versionLabel(version) : "version"}
        </h1>
        <p className="max-w-2xl text-sm text-muted-foreground">
          {set ? `${originText(set)}. ` : ""}Review the wording and change anything you like; your changes replace this
          draft&apos;s wording. Triage doesn&apos;t change until the draft has passed calibration, been approved and
          been activated.
        </p>
      </div>
      {!Number.isFinite(version) ? (
        <Alert tone="danger" title="There is no such version" />
      ) : set && builtin.data ? (
        set.editable ? (
          <QuestionEditor key={set.version} source={set} builtin={builtin.data} editing />
        ) : (
          <Alert tone="warning" title="This version can't be changed in place">
            {set.status === "draft" || set.status === "approved"
              ? "Its calibration is running; wait for it to finish, then edit."
              : "It has been live or rejected, and past triage results name it, so it stays as it was. "}
            {set.status !== "draft" && set.status !== "approved" ? (
              <Link href={`/triage/questions/new?from=${set.version}`} className="font-medium underline">
                Edit a copy instead
              </Link>
            ) : null}
          </Alert>
        )
      ) : error ? (
        <Alert tone="danger" title="Couldn't load the wording">
          {error}
        </Alert>
      ) : (
        <p className="py-10 text-center text-sm text-muted-foreground" role="status">
          Loading wording…
        </p>
      )}
    </div>
  );
}
