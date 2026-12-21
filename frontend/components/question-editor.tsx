"use client";

// The question form, shared by "New question set", "Edit a copy" and "Edit questions".

import { useRouter } from "next/navigation";
import { useState } from "react";

import { ProblemAlert } from "@/components/question-sets";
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
  blank = false,
}: {
  source: QuestionSetDetail;
  builtin: QuestionSetDetail;
  requestedProfile?: string | null;
  editing?: boolean;
  /** A new set: every box starts empty, with the suggested text shown greyed out. */
  blank?: boolean;
}) {
  const { api } = useAuth();
  const router = useRouter();
  // Optional: the profile's own sample alerts are then part of the calibration.
  const profiles = useQuery("profiles", () => api.listProfiles());
  const suggested = toWording(builtin.questions);
  const [initial] = useState<Wording>(() =>
    blank
      ? (Object.fromEntries(Object.keys(suggested).map((k) => [k, ""])) as Wording)
      : toWording(source.questions),
  );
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

  const emptyBoxes = (Object.keys(wording) as (keyof Wording)[]).filter((k) => !wording[k].trim());
  // Tying the same wording to another profile is a change too: its sample alerts join the calibration.
  const unchanged =
    !blank &&
    wordingChanges(initial, wording).length === 0 &&
    profileId === sourceProfile &&
    (!editing || rationale.trim() === initialRationale.trim());
  const missingDescription = !rationale.trim();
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
    for (const k of emptyBoxes) found[k] = "Write this question (the grey text is only a suggestion).";
    if (missingDescription) found.rationale = "Describe what this question set is for.";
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
        await api.editQuestionSet(source.version, { questions: toSpec(wording), rationale: rationale.trim() });
        router.push(`/triage/questions/${source.version}`);
        return;
      }
      const created = await api.createQuestionSet({
        questions: toSpec(wording),
        rationale: rationale.trim(),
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
              const changed = !blank && value.trim() !== initial[f.field].trim();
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
                    className="min-h-16 placeholder:text-muted-foreground/60"
                    placeholder={suggested[f.field]}
                    required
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
        <CardHeader title="Save" />
        <CardBody className="space-y-4">
          <Field
            label="Description"
            htmlFor="rationale"
            error={errors.rationale}
            hint="What this question set is for. It is shown under the version's name."
          >
            <Textarea
              id="rationale"
              className="min-h-16 placeholder:text-muted-foreground/60"
              placeholder="e.g. Questions for the ShopFast checkout system, with its payment and order services."
              value={rationale}
              maxLength={MAX_RATIONALE}
              disabled={saving}
              required
              aria-invalid={!!errors.rationale}
              onChange={(e) => {
                setRationale(e.target.value);
                setErrors((found) => ({ ...found, rationale: "" }));
              }}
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
                {editing ? "Change some questions first" : "Change some questions or choose a profile first"}
              </span>
            ) : blank && emptyBoxes.length ? (
              <span className="text-xs text-muted-foreground">
                {emptyBoxes.length} {emptyBoxes.length === 1 ? "box is" : "boxes are"} still empty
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
