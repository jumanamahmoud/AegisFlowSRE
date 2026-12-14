"use client";

// The question wording form, shared by "New version" and "Edit this draft".

import { useRouter } from "next/navigation";
import { useState } from "react";

import { ProblemAlert, WordingDiff } from "@/components/question-sets";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Alert, Field, Select, Textarea } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import {
  FIELD_GROUPS,
  MAX_RATIONALE,
  type Wording,
  fieldLabel,
  splitErrors,
  toSpec,
  toWording,
  validateWording,
  versionLabel,
  wordingChanges,
} from "@/lib/questions";
import type { QuestionSetDetail } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

/**
 * The wording form. Without ``editing`` it saves a new draft based on ``source``;
 * with it, it changes ``source`` (a draft) in place.
 */
export function QuestionEditor({
  source,
  builtin,
  requestedProfile = null,
  editing = false,
}: {
  source: QuestionSetDetail;
  builtin: QuestionSetDetail;
  requestedProfile?: string | null;
  editing?: boolean;
}) {
  const { api } = useAuth();
  const router = useRouter();
  // Optional: the profile's own sample alerts are then part of the calibration.
  const profiles = useQuery("profiles", () => api.listProfiles());
  const list = useQuery("question-sets", () => api.listQuestionSets());
  const activeVersion = list.data?.active_version ?? 0;
  const active = useQuery(`question-set:${activeVersion}`, () => api.getQuestionSet(activeVersion), {
    enabled: activeVersion !== 0,
  });

  const [initial] = useState<Wording>(() => toWording(source.questions));
  const [wording, setWording] = useState<Wording>(initial);
  const initialRationale = editing ? (source.rationale ?? "") : "";
  const [rationale, setRationale] = useState(initialRationale);
  // Starts with the profile of the version being copied, if any.
  const sourceProfile = source.profile_id ?? "";
  const [profileId, setProfileId] = useState(requestedProfile ?? sourceProfile);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<{
    message: string;
    errors: string[];
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [against, setAgainst] = useState<"source" | "builtin" | "active">("builtin");

  const compare: Record<typeof against, Wording> = {
    source: initial,
    builtin: toWording(builtin.questions),
    active: active.data ? toWording(active.data.questions) : toWording(builtin.questions),
  };
  const options: [typeof against, string][] = [["builtin", versionLabel(0)]];
  if (active.data) options.push(["active", `Version ${activeVersion} (active)`]);
  if (editing) options.push(["source", "Before your edits"]);
  else if (source.version !== 0 && source.version !== activeVersion)
    options.push(["source", versionLabel(source.version)]);
  const changes = wordingChanges(compare[against], wording);
  // Tying the same wording to another profile is a change too: its sample alerts join the calibration.
  const unchanged =
    wordingChanges(initial, wording).length === 0 &&
    profileId === sourceProfile &&
    (!editing || rationale.trim() === initialRationale.trim());
  // Editing a calibrated or approved draft clears its result: it was for the old wording.
  const willClear = editing
    ? [
        source.calibration ? "its calibration result" : null,
        source.status === "approved" ? "its approval" : null,
      ].filter((x): x is string => !!x)
    : [];

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setProblem(null);
    const found = validateWording(wording);
    setErrors(found);
    if (Object.keys(found).length) {
      setProblem({
        message: "Some fields need a change.",
        errors: Object.entries(found).map(([field, text]) => `${fieldLabel(field)}: ${text}`),
      });
      return;
    }
    setSaving(true);
    try {
      if (editing) {
        await api.editQuestionSet(source.version, {
          questions: toSpec(wording),
          ...(rationale.trim() ? { rationale: rationale.trim() } : {}),
        });
        router.push(`/triage/questions/${source.version}`);
        return;
      }
      const created = await api.createQuestionSet({
        questions: toSpec(wording),
        ...(rationale.trim() ? { rationale: rationale.trim() } : {}),
        ...(profileId ? { profile_id: profileId } : {}),
      });
      router.push(`/triage/questions/${created.version}`);
    } catch (err) {
      if (err instanceof ApiError) {
        const { fields, other } = splitErrors(err.errors);
        setErrors(fields);
        // Also listed here: the field itself can be far up the page.
        const listed = Object.entries(fields).map(([field, text]) => `${fieldLabel(field)}: ${text}`);
        setProblem({ message: err.detail, errors: [...listed, ...other] });
      } else {
        setProblem({ message: "Something went wrong. Please try again.", errors: [] });
      }
      setSaving(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-5" noValidate>
      {FIELD_GROUPS.map((group) => (
        <Card key={group.title}>
          <CardHeader title={group.title} description={group.description} />
          <CardBody className="space-y-4">
            {group.fields.map((f) => {
              const value = wording[f.field];
              const changed = value.trim() !== initial[f.field].trim();
              return (
                <Field
                  key={f.field}
                  label={f.label}
                  htmlFor={f.field}
                  error={errors[f.field]}
                  hint={
                    <span className="flex items-center gap-2">
                      {value.trim().length} / {f.limit}
                      {changed ? <Badge tone="info">Changed</Badge> : null}
                      {changed ? (
                        <button
                          type="button"
                          className="underline underline-offset-4 hover:text-foreground"
                          onClick={() => setWording((w) => ({ ...w, [f.field]: initial[f.field] }))}
                        >
                          Undo
                        </button>
                      ) : null}
                    </span>
                  }
                >
                  <Textarea
                    id={f.field}
                    className="min-h-16"
                    value={value}
                    disabled={saving}
                    aria-invalid={!!errors[f.field]}
                    onChange={(e) => {
                      const text = e.target.value;
                      setWording((w) => ({ ...w, [f.field]: text }));
                      setErrors((found) => ({ ...found, [f.field]: "" }));
                    }}
                  />
                </Field>
              );
            })}
          </CardBody>
        </Card>
      ))}

      <Card>
        <CardHeader
          title="Your changes"
          description={`${changes.length} ${changes.length === 1 ? "field differs" : "fields differ"}`}
          action={
            options.length > 1 ? (
              <Select
                aria-label="Compare with"
                className="w-auto"
                value={against}
                onChange={(e) => setAgainst(e.target.value as typeof against)}
              >
                {options.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
            ) : (
              <span className="text-xs text-muted-foreground">Compared with the built-in</span>
            )
          }
        />
        <CardBody>
          <WordingDiff changes={changes} emptyText="No changes yet." />
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Save" />
        <CardBody className="space-y-4">
          <Field label="Why this change? (optional)" htmlFor="rationale">
            <Textarea
              id="rationale"
              className="min-h-16"
              value={rationale}
              maxLength={MAX_RATIONALE}
              disabled={saving}
              onChange={(e) => setRationale(e.target.value)}
            />
          </Field>
          {editing ? (
            source.profile_id ? (
              <p className="text-sm text-muted-foreground">
                Stays tied to the {source.profile_name ?? "system"} profile, so calibration uses its test alerts.
              </p>
            ) : null
          ) : profiles.data?.length ? (
            <Field
              label="System profile (optional)"
              htmlFor="profile"
              hint="Calibration then tests this version on alerts made from that profile, and the wording may name its services."
            >
              <Select id="profile" value={profileId} disabled={saving} onChange={(e) => setProfileId(e.target.value)}>
                <option value="">None</option>
                {profiles.data.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.summary?.system ?? "Profile"} ({p.filename ?? p.id.slice(0, 8)}, {p.uploaded_at.slice(0, 10)})
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          {willClear.length ? (
            <Alert tone="warning" title="Saving means calibrating again">
              This version was checked with its old wording, so saving clears {willClear.join(" and ")}. Run the
              calibration again before it can be approved and made live.
            </Alert>
          ) : null}
          {problem ? <ProblemAlert title="The draft wasn't saved" {...problem} /> : null}
          <div className="flex items-center justify-end gap-3">
            {unchanged ? (
              <span className="text-xs text-muted-foreground">
                {editing ? "Change some wording first" : "Change some wording or choose a profile first"}
              </span>
            ) : null}
            <Button type="submit" size="lg" disabled={saving || unchanged}>
              {saving ? "Saving…" : editing ? "Save changes" : "Save draft"}
            </Button>
          </div>
        </CardBody>
      </Card>
    </form>
  );
}
