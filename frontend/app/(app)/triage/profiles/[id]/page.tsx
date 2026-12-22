"use client";

import { ArrowLeft, Pencil } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { AdminOnly } from "@/components/admin-only";
import { fingerprint } from "@/components/profile-list";
import { ProfileFormat } from "@/components/profile-format";
import {
  type CheckedProfile,
  type ProfileProblem,
  ProfileReview,
  ProfileSaved,
  toProblem,
} from "@/components/profile-review";
import { ProblemAlert } from "@/components/question-sets";
import {
  DraftOptions,
  ProfileVersions,
  TestAlertsPreview,
  versionsFor,
} from "@/components/triage-setup";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert, Field, Input, Textarea } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import { versionLabel } from "@/lib/questions";
import type {
  DraftResult,
  ProfileDetail,
  ProfileInput,
  ProfileUploadResult,
} from "@/lib/types";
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
  const sets = useQuery("question-sets", () => api.listQuestionSets());
  const [drafted, setDrafted] = useState<DraftResult | null>(null);
  const data = profile.data;
  const versions = versionsFor(sets.data?.versions, id);
  // Only the current profile makes new questions; older ones are for review.
  const current = !sets.data?.current_profile_id || sets.data.current_profile_id === id;
  const editSection = useRef<HTMLDivElement>(null);

  return (
    <div className="space-y-5">
      <Link
        href="/triage/profiles"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden />
        Triage setup
      </Link>
      {!data ? (
        profile.error ? (
          <Alert tone="danger" title="Couldn't load this profile">
            {profile.error}
          </Alert>
        ) : (
          <p
            className="py-10 text-center text-sm text-muted-foreground"
            role="status"
          >
            Loading profile…
          </p>
        )
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h1 className="text-3xl font-bold tracking-tight">
                {data.summary?.system ?? "System profile"}
              </h1>
              <p className="max-w-3xl text-sm text-muted-foreground">
                {data.filename} · uploaded {formatDateTime(data.uploaded_at)} by{" "}
                {data.uploaded_by} · <span className="font-mono">{fingerprint(data.sha256)}</span>
              </p>
              <ProfileLabel profile={data} onSaved={() => void profile.refresh()} />
            </div>
            {typeof data.yaml === "string" ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  editSection.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
                  document.getElementById("profile-text")?.focus({ preventScroll: true });
                }}
              >
                <Pencil className="size-4" aria-hidden />
                Edit
              </Button>
            ) : null}
          </div>

          {!current ? (
            <Alert tone="warning" title="Kept for review">
              This isn&apos;t the current profile, so new questions can&apos;t
              be made from it. To go back to it, use{" "}
              <Link
                href="/triage/profiles"
                className="underline underline-offset-4"
              >
                Upload this again
              </Link>{" "}
              in Triage setup: it becomes current and the service map is loaded
              from it.
            </Alert>
          ) : null}

          <Card>
            <CardHeader
              title="Triage questions from this profile"
              description="Drafts made from this profile. Each one is tested on this profile's test alerts before it can be used"
            />
            <CardBody className="space-y-4">
              {versions.length ? (
                <ProfileVersions
                  versions={versions}
                  highlight={drafted?.version}
                />
              ) : sets.data ? (
                <p className="text-sm text-muted-foreground">
                  No drafts yet.{current ? " Make one:" : ""}
                </p>
              ) : null}
              {sets.data && current ? (
                <DraftOptions
                  profileId={data.id}
                  activeVersion={sets.data.active_version}
                  onDrafted={(d) => {
                    setDrafted(d);
                    void sets.refresh();
                  }}
                />
              ) : null}
              {drafted ? (
                <Alert
                  tone="success"
                  title={`${versionLabel(drafted.version)} drafted`}
                >
                  <Link
                    href={`/triage/questions/${drafted.version}`}
                    className="underline underline-offset-4"
                  >
                    Review it
                  </Link>
                  , or{" "}
                  <Link
                    href={`/triage/questions/${drafted.version}/edit`}
                    className="underline underline-offset-4"
                  >
                    edit its wording
                  </Link>
                  , then calibrate it.
                </Alert>
              ) : null}
            </CardBody>
          </Card>

          <section id="test-alerts">
            <Card>
              <CardHeader
                title="Test alerts made from this profile"
                description="What calibration rates a draft on. Labels come from fixed rules and your own samples, never from the AI"
              />
              <CardBody>
                <TestAlertsPreview profileId={data.id} />
              </CardBody>
            </Card>
          </section>

          <div ref={editSection} className="scroll-mt-24 pt-2">
            <h2 className="text-lg font-semibold">Edit this profile</h2>
            <p className="max-w-3xl text-sm text-muted-foreground">
              Saving makes a new profile; this one is kept, because question
              sets may refer to it.
            </p>
          </div>
          {typeof data.yaml !== "string" ? (
            <Alert tone="warning">
              This profile was saved under older rules and can&apos;t be edited.
              Upload a new file instead.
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
  // The review (or what's wrong) shows below the form: bring it into view, so
  // it's clear the changes still have to be confirmed.
  const outcome = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (checked || problem || saved) outcome.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, [checked, problem, saved]);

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
      const input: ProfileInput = {
        content: text,
        filename: yamlName(profile.filename),
      };
      if (notes.trim()) {
        input.notes = notes;
        input.notes_filename = "notes.md";
      }
      const result = await api.validateProfile(input);
      if (mine === attempt.current) setChecked({ input, result });
    } catch (err) {
      if (mine === attempt.current)
        setProblem(toProblem("The profile isn't ready to save", err));
    } finally {
      if (mine === attempt.current) setChecking(false);
    }
  }

  return (
    <>
      <Card>
        <CardHeader
          title="Edit"
          description="You can review your changes before they are saved"
        />
        <CardBody className="space-y-4">
          <Field
            label="Profile (YAML)"
            htmlFor="profile-text"
            hint="Saving makes this the current profile and loads it into the service map."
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
          <Field
            label="Notes (Markdown, optional)"
            htmlFor="notes-text"
            hint="Empty them to save without notes."
          >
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
            {unchanged ? (
              <span className="text-xs text-muted-foreground">
                Change something first
              </span>
            ) : null}
            <Button
              size="lg"
              disabled={unchanged || !text.trim() || checking || saving}
              onClick={() => void check()}
            >
              {checking ? "Checking…" : "Save changes"}
            </Button>
          </div>
        </CardBody>
      </Card>

      <div ref={outcome} className="scroll-mt-24 space-y-5 empty:hidden">
        {problem ? <ProblemAlert {...problem} /> : null}
        {checked ? (
          <ProfileReview
            key={checked.result.sha256}
            title="Review your changes"
            editing
            checked={checked}
            onProblem={setProblem}
            onUploaded={(result) => {
              setSaved(result);
              setChecked(null);
            }}
            onBusy={setSaving}
          />
        ) : null}
        {saved ? (
          <ProfileSaved
            title="Changes saved"
            result={saved}
            next={
              <>
                Next:{" "}
                <Link
                  href="/triage/profiles#step-2"
                  className="underline underline-offset-4"
                >
                  draft triage questions from the new profile
                </Link>
                .
              </>
            }
          />
        ) : null}
      </div>
    </>
  );
}

/** The profile's short label, with a way to change or clear it. */
function ProfileLabel({ profile, onSaved }: { profile: ProfileDetail; onSaved: () => void }) {
  const { api } = useAuth();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(profile.label ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await api.setProfileLabel(profile.id, value.trim() || null);
      setEditing(false);
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't save the label.");
    } finally {
      setSaving(false);
    }
  }

  if (!editing) {
    return (
      <p className="mt-1 flex items-baseline gap-2 text-sm">
        {profile.label ? (
          <span>Label: “{profile.label}”</span>
        ) : (
          <span className="text-muted-foreground italic">No label</span>
        )}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setValue(profile.label ?? "");
            setEditing(true);
          }}
        >
          {profile.label ? "Change label" : "Add a label"}
        </Button>
      </p>
    );
  }
  return (
    <form
      className="mt-2 flex max-w-xl flex-wrap items-end gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="min-w-64 flex-1">
        <Field label="Label" htmlFor="label" error={error} hint="Leave empty to remove it">
          <Input id="label" autoFocus maxLength={80} value={value} onChange={(e) => setValue(e.target.value)} />
        </Field>
      </div>
      <Button type="submit" size="sm" disabled={saving}>
        {saving ? "Saving…" : "Save label"}
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
        Cancel
      </Button>
    </form>
  );
}
