"use client";

import { useRef, useState } from "react";

import { AdminOnly } from "@/components/admin-only";
import { TierBadge } from "@/components/service-facts";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Input } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import { notesFileError, profileFileError } from "@/lib/profile-files";
import type { ImportReport, ProfileCheck, ProfileContent, ProfileInput, ProfileUploadResult } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

export default function ProfilesPage() {
  return (
    <AdminOnly>
      <Profiles />
    </AdminOnly>
  );
}

interface Problem {
  title: string;
  message: string;
  errors: string[];
}

function toProblem(title: string, err: unknown): Problem {
  return err instanceof ApiError
    ? { title, message: err.detail, errors: err.errors }
    : { title, message: "The file couldn't be read. Please try again.", errors: [] };
}

function Profiles() {
  const { api } = useAuth();
  const profiles = useQuery("profiles", () => api.listProfiles());
  const [profileFile, setProfileFile] = useState<File | null>(null);
  const [notesFile, setNotesFile] = useState<File | null>(null);
  const [importServices, setImportServices] = useState(false);
  const [checked, setChecked] = useState<{ input: ProfileInput; result: ProfileCheck } | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [saved, setSaved] = useState<ProfileUploadResult | null>(null);
  const [busy, setBusy] = useState<"check" | "save" | null>(null);
  const [confirming, setConfirming] = useState(false);
  // A newer choice of files makes an unfinished check out of date.
  const attempt = useRef(0);

  const profileError = profileFile ? profileFileError(profileFile) : null;
  const notesError = notesFile ? notesFileError(notesFile) : null;

  function reset() {
    attempt.current += 1;
    setChecked(null);
    setProblem(null);
    setSaved(null);
    setBusy(null);
  }

  async function check() {
    if (!profileFile || profileError || notesError) return;
    reset();
    const mine = attempt.current;
    setBusy("check");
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
      if (mine === attempt.current) setBusy(null);
    }
  }

  async function save() {
    if (!checked) return;
    setConfirming(false);
    setBusy("save");
    setProblem(null);
    try {
      // Exactly the text that was checked.
      const result = await api.uploadProfile({ ...checked.input, import_services: importServices });
      setSaved(result);
      setChecked(null);
    } catch (err) {
      setProblem(toProblem("The upload didn't finish", err));
    } finally {
      setBusy(null);
      void profiles.refresh();
    }
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">System profile</h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Describes your services, how they depend on each other and how they fail. Importing it fills the service map,
          which gives triage its facts about each service.
        </p>
      </div>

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
                disabled={busy === "save"}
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
                disabled={busy === "save"}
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
              disabled={!profileFile || !!profileError || !!notesError || busy !== null}
            >
              {busy === "check" ? "Checking…" : "Check files"}
            </Button>
          </div>
        </CardBody>
      </Card>

      {problem ? (
        <Alert tone="danger" title={problem.title}>
          <p>{problem.message}</p>
          {problem.errors.length ? (
            <ul className="mt-1 list-disc space-y-0.5 pl-5">
              {problem.errors.map((e) => (
                <li key={e} className="break-words">
                  {e}
                </li>
              ))}
            </ul>
          ) : null}
        </Alert>
      ) : null}

      {checked ? (
        <Card>
          <CardHeader
            title="2. Review and upload"
            description={`${checked.result.summary.system}: ${counts(checked.result)}`}
          />
          <CardBody className="space-y-4">
            <Warnings items={checked.result.warnings} />
            <ParsedProfile content={checked.result.content} />
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-0.5 size-4"
                checked={importServices}
                disabled={busy !== null}
                onChange={(e) => setImportServices(e.target.checked)}
              />
              <span>
                Add and update these services in the service map
                <span className="block text-xs text-muted-foreground">
                  Services and links that aren&apos;t in the profile are left alone.
                </span>
              </span>
            </label>
            <div className="flex justify-end">
              <Button
                size="lg"
                disabled={busy !== null}
                onClick={() => (importServices ? setConfirming(true) : void save())}
              >
                {busy === "save" ? "Uploading…" : importServices ? "Upload and import" : "Upload profile"}
              </Button>
            </div>
          </CardBody>
        </Card>
      ) : null}

      {saved ? (
        <Alert tone="success" title="Profile uploaded">
          {saved.import ? <ImportSummary report={saved.import} /> : "The service map was not changed."}
        </Alert>
      ) : null}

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
                  <span className="text-xs text-muted-foreground">
                    {formatDateTime(p.uploaded_at)} · {p.uploaded_by}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>

      <ConfirmDialog
        open={confirming}
        title="Update the service map?"
        confirmLabel="Upload and import"
        onConfirm={() => void save()}
        onCancel={() => setConfirming(false)}
      >
        The name, tier, purpose, failure modes and dependencies in this profile replace what the map has for the same
        services. Triage uses the new facts straight away.
      </ConfirmDialog>
    </div>
  );
}

function plural(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`;
}

function counts({ summary }: ProfileCheck): string {
  return [
    plural(summary.services, "service", "services"),
    plural(summary.dependencies, "dependency", "dependencies"),
    plural(summary.sample_alerts, "sample alert", "sample alerts"),
    summary.notes_chars ? `notes (${summary.notes_chars} characters)` : "no notes",
  ].join(", ");
}

function Warnings({ items }: { items: string[] }) {
  if (!items.length) {
    return <Alert tone="success">The files are valid.</Alert>;
  }
  return (
    <Alert tone="warning" title="Valid, but some text reads like instructions to an AI">
      <p>It is treated as plain data. Check that it belongs there.</p>
      <ul className="mt-1 list-disc pl-5">
        {items.map((w) => (
          <li key={w} className="break-words">
            {w}
          </li>
        ))}
      </ul>
    </Alert>
  );
}

function ParsedProfile({ content }: { content: ProfileContent }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-2xl text-left text-sm">
        <thead className="text-xs text-muted-foreground">
          <tr className="border-b">
            <th className="py-2 pr-4 font-medium">Service</th>
            <th className="py-2 pr-4 font-medium">Tier</th>
            <th className="py-2 pr-4 font-medium">Depends on</th>
            <th className="py-2 font-medium">Known failure modes</th>
          </tr>
        </thead>
        <tbody className="divide-y align-top">
          {content.services.map((s) => (
            <tr key={s.id}>
              <td className="py-2 pr-4">
                <span className="font-mono text-xs">{s.id}</span>
                {s.purpose ? <span className="block max-w-64 text-xs text-muted-foreground">{s.purpose}</span> : null}
              </td>
              <td className="py-2 pr-4">
                <TierBadge tier={s.tier} />
              </td>
              <td className="py-2 pr-4">
                <Lines items={(s.depends_on ?? []).map((d) => d.target + (d.kind === "external" ? " (external)" : ""))} />
              </td>
              <td className="py-2">
                <Lines items={s.known_failure_modes ?? []} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Lines({ items }: { items: string[] }) {
  if (!items.length) return <span className="text-muted-foreground">None</span>;
  return (
    <ul>
      {items.map((i) => (
        <li key={i}>{i}</li>
      ))}
    </ul>
  );
}

function ImportSummary({ report }: { report: ImportReport }) {
  const links = report.dependencies;
  return (
    <>
      <p>
        Services: {report.services_created.length} added, {report.services_updated.length} updated,{" "}
        {report.services_unchanged.length} unchanged. Dependencies: {links.created ?? 0} added, {links.updated ?? 0}{" "}
        updated, {links.unchanged ?? 0} unchanged.
      </p>
      {report.errors.length ? (
        <>
          <p className="mt-2 font-medium">Not imported:</p>
          <ul className="list-disc pl-5">
            {report.errors.map((e) => (
              <li key={e} className="break-words">
                {e}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
}
