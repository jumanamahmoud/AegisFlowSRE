"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useRef, useState } from "react";

import { AdminOnly } from "@/components/admin-only";
import { ProfileFormat } from "@/components/profile-format";
import {
  type CheckedProfile,
  type ProfileProblem,
  ProfileReview,
  ProfileSaved,
  toProblem,
} from "@/components/profile-review";
import { ProblemAlert } from "@/components/question-sets";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert, Field, Textarea } from "@/components/ui/field";
import { useAuth } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import type { ProfileDetail, ProfileInput, ProfileUploadResult } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

export default function EditProfilePage() {
  return (
    <AdminOnly>
      <EditProfile />
    </AdminOnly>
  );
}

function EditProfile() {
  const { id } = useParams<{ id: string }>();
  const { api } = useAuth();
  const profile = useQuery(`profile:${id}`, () => api.getProfile(id));
  const data = profile.data;

  return (
    <div className="space-y-5">
      <Link
        href="/triage/profiles"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden />
        All profiles
      </Link>
      {!data ? (
        profile.error ? (
          <Alert tone="danger" title="Couldn't load this profile">
            {profile.error}
          </Alert>
        ) : (
          <p className="py-10 text-center text-sm text-muted-foreground" role="status">
            Loading profile…
          </p>
        )
      ) : (
        <>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Edit {data.summary?.system ?? "profile"}</h1>
            <p className="max-w-3xl text-sm text-muted-foreground">
              Uploaded {formatDateTime(data.uploaded_at)} by {data.uploaded_by}. Saving makes a new profile; this one is
              kept, because question sets may refer to it.
            </p>
          </div>
          {typeof data.yaml !== "string" ? (
            <Alert tone="warning">
              This profile was saved under older rules and can&apos;t be edited. Upload a new file instead.
            </Alert>
          ) : (
            <>
              <Editor key={data.id} profile={data} yaml={data.yaml} />
              <ProfileFormat />
            </>
          )}
        </>
      )}
    </div>
  );
}

/** The editor always works in YAML, whatever the original file was. */
function yamlName(filename: string | null): string {
  return `${(filename ?? "profile").replace(/\.[^.]*$/, "")}.yaml`;
}

function Editor({ profile, yaml }: { profile: ProfileDetail; yaml: string }) {
  const { api } = useAuth();
  const savedNotes = profile.content.notes ?? "";
  const [text, setText] = useState(yaml);
  const [notes, setNotes] = useState(savedNotes);
  const [checked, setChecked] = useState<CheckedProfile | null>(null);
  const [problem, setProblem] = useState<ProfileProblem | null>(null);
  const [saved, setSaved] = useState<ProfileUploadResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  // A newer edit makes an unfinished check out of date.
  const attempt = useRef(0);
  const unchanged = text === yaml && notes === savedNotes;

  function reset() {
    attempt.current += 1;
    setChecked(null);
    setProblem(null);
    setSaved(null);
    setChecking(false);
  }

  async function check() {
    reset();
    const mine = attempt.current;
    setChecking(true);
    try {
      const input: ProfileInput = { content: text, filename: yamlName(profile.filename) };
      if (notes.trim()) {
        input.notes = notes;
        input.notes_filename = "notes.md";
      }
      const result = await api.validateProfile(input);
      if (mine === attempt.current) setChecked({ input, result });
    } catch (err) {
      if (mine === attempt.current) setProblem(toProblem("The profile isn't ready to save", err));
    } finally {
      if (mine === attempt.current) setChecking(false);
    }
  }

  return (
    <>
      <Card>
        <CardHeader title="1. Edit" description="Nothing is saved until you upload in step 2" />
        <CardBody className="space-y-4">
          <Field
            label="Profile (YAML)"
            htmlFor="profile-text"
            hint="The service map only changes if you choose to replace it in step 2."
          >
            <Textarea
              id="profile-text"
              className="min-h-96 font-mono text-xs leading-relaxed"
              spellCheck={false}
              value={text}
              disabled={saving}
              onChange={(e) => {
                reset();
                setText(e.target.value);
              }}
            />
          </Field>
          <Field label="Notes (Markdown, optional)" htmlFor="notes-text" hint="Empty them to save without notes.">
            <Textarea
              id="notes-text"
              className="min-h-32 font-mono text-xs leading-relaxed"
              value={notes}
              disabled={saving}
              onChange={(e) => {
                reset();
                setNotes(e.target.value);
              }}
            />
          </Field>
          <div className="flex items-center justify-end gap-3">
            {unchanged ? <span className="text-xs text-muted-foreground">Change something first</span> : null}
            <Button
              size="lg"
              disabled={unchanged || !text.trim() || checking || saving}
              onClick={() => void check()}
            >
              {checking ? "Checking…" : "Check changes"}
            </Button>
          </div>
        </CardBody>
      </Card>

      {problem ? <ProblemAlert {...problem} /> : null}
      {checked ? (
        <ProfileReview
          key={checked.result.sha256}
          title="2. Review and upload"
          checked={checked}
          onProblem={setProblem}
          onUploaded={(result) => {
            setSaved(result);
            setChecked(null);
          }}
          onBusy={setSaving}
        />
      ) : null}
      {saved ? <ProfileSaved result={saved} /> : null}
    </>
  );
}
