"use client";

import Link from "next/link";
import { Suspense, useRef, useState } from "react";

import { AdminOnly } from "@/components/admin-only";
import { ProfileFormat } from "@/components/profile-format";
import { ProfileList } from "@/components/profile-list";
import {
  type CheckedProfile,
  type ProfileProblem,
  ProfileReview,
  ProfileSaved,
  plural,
  toProblem,
} from "@/components/profile-review";
import { ProblemAlert, RollbackButton } from "@/components/question-sets";
import { GateCard, SetupStrip, versionUnderTest } from "@/components/triage-gate";
import {
  DraftOptions,
  GoLiveExplanation,
  ProfileVersions,
  SetupStep,
  type StepState,
  versionsFor,
} from "@/components/triage-setup";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Alert, Field, Input } from "@/components/ui/field";
import { useAuth } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import { notesFileError, profileFileError } from "@/lib/profile-files";
import { versionLabel } from "@/lib/questions";
import type { DraftResult, ProfileInput, ProfileRow, ProfileUploadResult } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

export default function ProfilesPage() {
  return (
    <AdminOnly>
      <Suspense>
        <Profiles />
      </Suspense>
    </AdminOnly>
  );
}

function Profiles() {
  const { api } = useAuth();
  const profiles = useQuery("profiles", () => api.listProfiles());
  const sets = useQuery("question-sets", () => api.listQuestionSets());
  const [drafted, setDrafted] = useState<DraftResult | null>(null);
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

  const list = profiles.data ?? [];
  // The current profile: the one in the service map (else the newest). Older ones are for review.
  const selected: ProfileRow | null = list.find((p) => p.current) ?? list.find((p) => !p.archived_at) ?? null;
  const activeVersion = sets.data?.active_version ?? 0;
  const versions = versionsFor(sets.data?.versions, selected?.id ?? null);
  const live = versions.some((v) => v.active);

  const step1: StepState = selected ? "done" : "current";
  const step2: StepState = !selected ? "locked" : versions.length ? "done" : "current";
  const step3: StepState = !versions.length ? "locked" : live ? "done" : "current";
  const tested = versionUnderTest(versions);
  // Step 3 is where the work is while a newer version is on its way, even if an older one is live.
  const currentStep = step1 === "current" ? 1 : step2 === "current" ? 2 : tested && !tested.active ? 3 : null;
  const threshold = sets.data?.policy?.escalation_threshold;

  async function refreshAll() {
    setDrafted(null);
    await Promise.all([profiles.refresh(), sets.refresh()]);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Triage setup &amp; calibration</h1>
          <p className="mt-1 max-w-3xl text-sm text-pretty text-muted-foreground">
            Tailor Jev&apos;s questions to your system profile, calibrate them against labelled test alerts, and pass
            the safety gate before activating. Nothing changes in live triage until you activate a version in step 3.
          </p>
        </div>
        {sets.data ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Badge tone="info" className="font-mono">
              Active: v{activeVersion}
              {threshold !== undefined ? ` · escalates at ${Math.round(threshold * 100)}%` : ""}
            </Badge>
            <RollbackButton activeVersion={activeVersion} variant="outline" onDone={() => void refreshAll()} />
          </div>
        ) : null}
      </div>

      <SetupStrip profile={selected} versions={versions} activeVersion={activeVersion} current={currentStep} />

      <ol className="list-none">
        <SetupStep
          n={1}
          title="Upload your system profile"
          state={step1}
          explanation={
            <>
              <p>
                A short YAML or JSON file that describes your services: what each does, how important it is, what it
                depends on and how it fails. Add an optional Markdown notes file with architecture, how you judge impact
                and past incidents.
              </p>
              <p>
                It is used three ways: the AI reads it to draft questions (step 2), test alerts are made from it to
                check a draft (step 3), and it replaces the service map that gives triage its facts about each
                service. The newest upload is the current profile; older ones are kept for review.
              </p>
            </>
          }
        >
          {selected ? (
            <Alert
              tone="success"
              title={`Current system: ${selected.summary?.system ?? "Unreadable profile"}${selected.label ? ` “${selected.label}”` : ""}`}
            >
              The current profile: steps 2 and 3 work with it
              {selected.in_service_map ? " and the service map was loaded from it" : ""}. {selected.filename} · uploaded{" "}
              {formatDateTime(selected.uploaded_at)} by {selected.uploaded_by} ·{" "}
              <Link
                href={`/triage/profiles/${selected.id}`}
                className="underline underline-offset-4"
              >
                Open profile and its test alerts
              </Link>
            </Alert>
          ) : null}

          <Card>
            <CardHeader
              title={selected ? "Upload a new profile" : "Choose files"}
              description="Nothing is saved until you check the files and upload them"
            />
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
              title="Review and upload"
              checked={checked}
              onProblem={setProblem}
              onUploaded={(result) => {
                setSaved(result);
                setChecked(null);
                void profiles.refresh();
                void refreshAll();
              }}
              onFailed={() => void profiles.refresh()}
              onBusy={setSaving}
            />
          ) : null}

          {saved ? (
            <ProfileSaved
              result={saved}
              next={
                <>
                  Next:{" "}
                  <a href="#step-2" className="underline underline-offset-4">
                    draft triage questions from it in step 2
                  </a>
                  .
                </>
              }
            />
          ) : null}

          {list.length ? (
            <ProfileList profiles={list} activeVersion={sets.data?.active_version} onChanged={refreshAll} />
          ) : null}
          {profiles.error ? <p className="text-sm text-destructive">{profiles.error}</p> : null}

          <ProfileFormat />
        </SetupStep>

        <SetupStep
          n={2}
          title="Draft triage questions"
          state={step2}
          explanation={
            <p>
              Jev rates every alert by answering three questions: its category, its severity and whether to escalate.
              Make a draft of those questions for {selected?.summary?.system ?? "your system"}, with the AI or by hand.
              A draft is only a proposal: it is tested in step 3 before it can be used.
            </p>
          }
          locked="Upload a system profile in step 1 first."
        >
          {selected ? (
            <>
              {versions.length ? (
                <p className="text-sm text-muted-foreground">
                  {plural(versions.length, "draft has", "drafts have")} been made from this profile already (see step
                  3). You can make another.
                </p>
              ) : null}
              <DraftOptions
                profileId={selected.id}
                activeVersion={activeVersion}
                onDrafted={(d) => {
                  setDrafted(d);
                  void sets.refresh();
                }}
              />
              {drafted ? (
                <Alert tone="success" title={`${versionLabel(drafted.version)} drafted`}>
                  {drafted.changes_from_active.length} wording change(s) from the version in use.{" "}
                  <Link href={`/triage/questions/${drafted.version}`} className="underline underline-offset-4">
                    Review it
                  </Link>
                  , or{" "}
                  <Link href={`/triage/questions/${drafted.version}/edit`} className="underline underline-offset-4">
                    edit its wording
                  </Link>
                  , then calibrate it in step 3.
                </Alert>
              ) : null}
            </>
          ) : null}
        </SetupStep>

        <SetupStep
          n={3}
          title="Test and go live"
          state={step3}
          explanation={<GoLiveExplanation />}
          locked="Make a draft in step 2 first."
        >
          {tested ? (
            <GateCard key={tested.version} version={tested.version} activeVersion={activeVersion} admin onChanged={refreshAll} />
          ) : null}
          <details className="group">
            <summary className="cursor-pointer text-sm font-medium text-muted-foreground hover:text-foreground">
              Every version made from this profile ({versions.length})
            </summary>
            <div className="mt-3 space-y-2">
              <ProfileVersions versions={versions} highlight={drafted?.version} />
              <Link href="/triage/questions" className={buttonVariants({ variant: "ghost", size: "sm" })}>
                All versions
              </Link>
            </div>
          </details>
        </SetupStep>
      </ol>
    </div>
  );
}
