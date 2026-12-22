"use client";

// Step 2 of uploading or editing a profile: show what was parsed and what it
// would change in the service map, then save it. Every upload becomes the
// current profile and is loaded into the map.

import { useState } from "react";

import { TierBadge } from "@/components/service-facts";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Input } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type {
  ImportReport,
  MapChanges,
  ProfileCheck,
  ProfileContent,
  ProfileInput,
  ProfileUploadResult,
} from "@/lib/types";

/** The exact text that was checked, and what the backend found in it. */
export interface CheckedProfile {
  input: ProfileInput;
  result: ProfileCheck;
}

export interface ProfileProblem {
  title: string;
  message: string;
  errors: string[];
}

export function toProblem(title: string, err: unknown): ProfileProblem {
  return err instanceof ApiError
    ? { title, message: err.detail, errors: err.errors }
    : { title, message: "Something went wrong. Please try again.", errors: [] };
}

export function ProfileReview({
  title,
  editing = false,
  checked,
  onProblem,
  onUploaded,
  onFailed,
  onBusy,
}: {
  title: string;
  /** Saving an edit rather than uploading files: only the wording differs. */
  editing?: boolean;
  checked: CheckedProfile;
  onProblem: (problem: ProfileProblem | null) => void;
  onUploaded: (result: ProfileUploadResult) => void;
  onFailed?: () => void;
  onBusy: (busy: boolean) => void;
}) {
  const { api } = useAuth();
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [label, setLabel] = useState("");
  const changes = checked.result.map_changes ?? null;

  // Every upload becomes the current profile and is loaded into the service map.
  async function save() {
    setConfirming(false);
    setSaving(true);
    onBusy(true);
    onProblem(null);
    try {
      const result = await api.uploadProfile({
        ...checked.input,
        import_services: true,
        ...(label.trim() ? { label: label.trim() } : {}),
      });
      setSaving(false);
      onBusy(false);
      onUploaded(result);
    } catch (err) {
      setSaving(false);
      onBusy(false);
      onProblem(toProblem(editing ? "Saving didn't finish" : "The upload didn't finish", err));
      onFailed?.();
    }
  }

  return (
    <Card>
      <CardHeader title={title} description={`${checked.result.summary.system}: ${counts(checked.result)}`} />
      <CardBody className="space-y-4">
        <Warnings items={checked.result.warnings} />
        <ParsedProfile content={checked.result.content} />
        <div className="space-y-2 rounded-md border p-3 text-sm">
          <p className="font-medium">
            {editing ? "Saving" : "Uploading"} makes this the current profile and
            loads it into the service map
          </p>
          {changes ? (
            <MapChangeList changes={changes} />
          ) : (
            <p className="text-muted-foreground">
              The service map can&apos;t be read right now, so the changes
              can&apos;t be shown.
            </p>
          )}
        </div>
        <div className="max-w-md">
          <Field
            label="Label (optional)"
            htmlFor="profile-label"
            hint="A few words to tell this profile apart from others of the same system, e.g. “Added fraud checks”"
          >
            <Input id="profile-label" maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} />
          </Field>
        </div>
        <div className="flex justify-end">
          <Button
            size="lg"
            disabled={saving}
            onClick={() => setConfirming(true)}
          >
            {editing
              ? saving ? "Saving…" : "Confirm and save"
              : saving ? "Uploading…" : "Upload and load into the map"}
          </Button>
        </div>
      </CardBody>
      <ConfirmDialog
        open={confirming}
        title={editing ? "Save your changes?" : "Upload and load it into the service map?"}
        confirmLabel={editing ? "Save" : "Upload"}
        destructive={
          !!changes && (changes.retired.length > 0 || changes.links_removed > 0)
        }
        onConfirm={() => void save()}
        onCancel={() => setConfirming(false)}
      >
        <p>
          It becomes the current profile: triage setup works with it, and triage
          uses its services and facts straight away. Earlier profiles stay for
          review.
        </p>
        {changes ? <MapChangeList changes={changes} className="mt-2" /> : null}
        <p className="mt-2">
          Removed services are retired, so past incidents keep their history.
        </p>
      </ConfirmDialog>
    </Card>
  );
}

/** What loading a profile would change in the service map, in words. */
export function MapChangeList({
  changes,
  className,
}: {
  changes: MapChanges;
  className?: string;
}) {
  const rows: [string, string[]][] = [
    ["added", changes.added],
    ["brought back (retired before)", changes.restored],
    ["updated", changes.updated],
    ["retired (not in this profile)", changes.retired],
  ];
  const shown = rows.filter(([, ids]) => ids.length);
  const links = [
    changes.links_added
      ? `${plural(changes.links_added, "dependency link", "dependency links")} added`
      : null,
    changes.links_removed
      ? `${plural(changes.links_removed, "dependency link", "dependency links")} closed`
      : null,
  ].filter(Boolean);
  if (!shown.length && !links.length) {
    return (
      <p className={className}>
        The service map already matches it: nothing changes.
      </p>
    );
  }
  return (
    <ul
      className={`list-disc space-y-0.5 pl-5 ${className ?? ""}`}
      aria-label="Service map changes"
    >
      {shown.map(([what, ids]) => (
        <li key={what}>
          {plural(ids.length, "service", "services")} {what}:{" "}
          <span className="font-mono text-xs break-all">{ids.join(", ")}</span>
        </li>
      ))}
      {links.map((l) => (
        <li key={l}>{l}</li>
      ))}
    </ul>
  );
}

export function ProfileSaved({
  title = "Profile uploaded",
  result,
  next,
}: {
  title?: string;
  result: ProfileUploadResult;
  next?: React.ReactNode;
}) {
  return (
    <Alert tone="success" title={title}>
      {result.import ? <ImportSummary report={result.import} /> : "The service map was not changed."}
      {next ? <p className="mt-2 font-medium">{next}</p> : null}
    </Alert>
  );
}

export function plural(n: number, one: string, many: string) {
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
        <thead className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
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
        Services: {report.services_created.length} added, {report.services_restored.length} restored,{" "}
        {report.services_updated.length} updated, {report.services_unchanged.length} unchanged,{" "}
        {report.services_retired.length} removed. Dependencies: {links.created ?? 0} added, {links.updated ?? 0}{" "}
        updated, {links.unchanged ?? 0} unchanged, {links.removed ?? 0} removed.
      </p>
      {report.errors.length ? (
        <>
          <p className="mt-2 font-medium">Problems:</p>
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
