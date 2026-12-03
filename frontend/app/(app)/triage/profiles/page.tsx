"use client";

import Link from "next/link";
import { useRef, useState } from "react";

import { AdminOnly } from "@/components/admin-only";
import { ProfileFormat } from "@/components/profile-format";
import {
  type CheckedProfile,
  type ProfileProblem,
  ProfileReview,
  ProfileSaved,
  plural,
  toProblem,
} from "@/components/profile-review";
import { ProblemAlert } from "@/components/question-sets";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { useAuth } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import { notesFileError, profileFileError } from "@/lib/profile-files";
import type { ProfileInput, ProfileUploadResult } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

export default function ProfilesPage() {
  return (
    <AdminOnly>
      <Profiles />
    </AdminOnly>
  );
}

function Profiles() {
  const { api } = useAuth();
  const profiles = useQuery("profiles", () => api.listProfiles());
  const [profileFile, setProfileFile] = useState<File | null>(null);
  const [notesFile, setNotesFile] = useState<File | null>(null);
  const [checked, setChecked] = useState<CheckedProfile | null>(null);
  const [problem, setProblem] = useState<ProfileProblem | null>(null);
  const [saved, setSaved] = useState<ProfileUploadResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  // A newer choice of files makes an unfinished check out of date.
  const attempt = useRef(0);

  const profileError = profileFile ? profileFileError(profileFile) : null;
  const notesError = notesFile ? notesFileError(notesFile) : null;

  function reset() {
    attempt.current += 1;
    setChecked(null);
    setProblem(null);
    setSaved(null);
    setChecking(false);
  }

  async function check() {
    if (!profileFile || profileError || notesError) return;
    reset();
    const mine = attempt.current;
    setChecking(true);
    try {
      const input: ProfileInput = { content: await profileFile.text(), filename: profileFile.name };
      if (notesFile) {
        input.notes = await notesFile.text();
        input.notes_filename = notesFile.name;
      }
      const result = await api.validateProfile(input);
      if (mine === attempt.current) setChecked({ input, result });
    } catch (err) {
      if (mine === attempt.current) setProblem(toProblem("The profile isn't ready to upload", err));
    } finally {
      if (mine === attempt.current) setChecking(false);
    }
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">System profile</h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Describes your services, how they depend on each other and how they fail. Importing it replaces the service
          map, which gives triage its facts about each service.
        </p>
      </div>

      <ProfileFormat />

      <Card>
        <CardHeader title="1. Choose files" description="Nothing is saved until you upload in step 2" />
        <CardBody className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Profile (required)"
              htmlFor="profile-file"
              error={profileError}
              hint=".json, .yaml or .yml, up to 64 KB"
            >
              <Input
                id="profile-file"
                type="file"
                accept=".json,.yaml,.yml"
                className="cursor-pointer py-1.5"
                disabled={saving}
                aria-invalid={!!profileError}
                onChange={(e) => {
                  reset();
                  setProfileFile(e.target.files?.[0] ?? null);
                }}
              />
            </Field>
            <Field
              label="Notes (optional)"
              htmlFor="notes-file"
              error={notesError}
              hint=".md: architecture, how you judge impact, past incidents"
            >
              <Input
                id="notes-file"
                type="file"
                accept=".md"
                className="cursor-pointer py-1.5"
                disabled={saving}
                aria-invalid={!!notesError}
                onChange={(e) => {
                  reset();
                  setNotesFile(e.target.files?.[0] ?? null);
                }}
              />
            </Field>
          </div>
          <div className="flex justify-end">
            <Button
              size="lg"
              onClick={() => void check()}
              disabled={!profileFile || !!profileError || !!notesError || checking || saving}
            >
              {checking ? "Checking…" : "Check files"}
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
            void profiles.refresh();
          }}
          onFailed={() => void profiles.refresh()}
          onBusy={setSaving}
        />
      ) : null}

      {saved ? <ProfileSaved result={saved} /> : null}

      <Card>
        <CardHeader title="Uploaded profiles" description="Newest first" />
        <CardBody>
          {profiles.error ? (
            <p className="text-sm text-destructive">{profiles.error}</p>
          ) : !profiles.data ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : profiles.data.length === 0 ? (
            <p className="text-sm text-muted-foreground">No profiles yet.</p>
          ) : (
            <ul className="divide-y text-sm">
              {profiles.data.map((p) => (
                <li key={p.id} className="flex flex-wrap items-baseline justify-between gap-x-4 py-2">
                  <span className="font-medium">
                    {p.summary?.system ?? "Unreadable profile"}
                    <span className="ml-2 font-normal text-muted-foreground">
                      {p.filename}
                      {p.summary ? ` · ${plural(p.summary.services, "service", "services")}` : ""}
                      {p.summary?.notes_chars ? " · with notes" : ""}
                    </span>
                  </span>
                  <span className="flex items-baseline gap-3 text-xs text-muted-foreground">
                    {formatDateTime(p.uploaded_at)} · {p.uploaded_by}
                    <Link
                      href={`/triage/profiles/${p.id}`}
                      aria-label={`Edit ${p.summary?.system ?? "profile"} from ${formatDateTime(p.uploaded_at)}`}
                      className="text-foreground underline underline-offset-4"
                    >
                      Edit
                    </Link>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
