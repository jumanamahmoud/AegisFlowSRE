"use client";

// Step 2 of uploading or editing a profile: show what was parsed, then save it
// and optionally import its services into the service map.

import { useState } from "react";

import { TierBadge } from "@/components/service-facts";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type {
  ImportReport,
  ProfileCheck,
  ProfileContent,
  ProfileInput,
  ProfileUploadResult,
  Service,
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
  checked,
  onProblem,
  onUploaded,
  onFailed,
  onBusy,
}: {
  title: string;
  checked: CheckedProfile;
  onProblem: (problem: ProfileProblem | null) => void;
  onUploaded: (result: ProfileUploadResult) => void;
  onFailed?: () => void;
  onBusy: (busy: boolean) => void;
}) {
  const { api } = useAuth();
  const [importServices, setImportServices] = useState(false);
  // The services the map has now, read when the user asks to import; null when not asking.
  const [current, setCurrent] = useState<Service[] | null>(null);
  const [saving, setSaving] = useState(false);

  const listed = new Set(checked.result.content.services.map((s) => s.id));
  const removed = (current ?? []).filter((s) => !listed.has(s.id));

  /** Importing replaces the map, so ask first if there is anything in it. */
  async function start() {
    if (!importServices) return save();
    setSaving(true);
    onBusy(true);
    onProblem(null);
    let services: Service[];
    try {
      services = await api.listServices();
    } catch (err) {
      setSaving(false);
      onBusy(false);
      onProblem(toProblem("Couldn't read the service map, so nothing was uploaded", err));
      return;
    }
    if (!services.length) return save();
    setSaving(false);
    onBusy(false);
    setCurrent(services);
  }

  async function save() {
    setCurrent(null);
    setSaving(true);
    onBusy(true);
    onProblem(null);
    try {
      const result = await api.uploadProfile({ ...checked.input, import_services: importServices });
      setSaving(false);
      onBusy(false);
      onUploaded(result);
    } catch (err) {
      setSaving(false);
      onBusy(false);
      onProblem(toProblem("The upload didn't finish", err));
      onFailed?.();
    }
  }

  return (
    <Card>
      <CardHeader title={title} description={`${checked.result.summary.system}: ${counts(checked.result)}`} />
      <CardBody className="space-y-4">
        <Warnings items={checked.result.warnings} />
        <ParsedProfile content={checked.result.content} />
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4"
            checked={importServices}
            disabled={saving}
            onChange={(e) => setImportServices(e.target.checked)}
          />
          <span>
            Replace the service map with these services
            <span className="block text-xs text-muted-foreground">
              Services, dependencies and facts that aren&apos;t in the profile are removed from the map.
            </span>
          </span>
        </label>
        <div className="flex justify-end">
          <Button size="lg" disabled={saving} onClick={() => void start()}>
            {saving ? "Uploading…" : importServices ? "Upload and import" : "Upload profile"}
          </Button>
        </div>
      </CardBody>
      <ConfirmDialog
        open={current !== null}
        title="Replace the service map?"
        confirmLabel="Replace"
        destructive
        onConfirm={() => void save()}
        onCancel={() => setCurrent(null)}
      >
        <p>
          The service map in Neo4j already has {plural(current?.length ?? 0, "service", "services")}. This profile
          replaces them, their facts and their dependencies. Triage uses the new map straight away.
        </p>
        {removed.length ? (
          <>
            <p className="mt-2 font-medium text-foreground">
              {plural(removed.length, "service is", "services are")} not in this profile and will be removed:
            </p>
            <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-5 font-mono text-xs" tabIndex={0}>
              {removed.map((s) => (
                <li key={s.id} className="break-all">
                  {s.id}
                </li>
              ))}
            </ul>
          </>
        ) : null}
        <p className="mt-2">Removed services are retired, so past incidents keep their history.</p>
      </ConfirmDialog>
    </Card>
  );
}

export function ProfileSaved({ result, next }: { result: ProfileUploadResult; next?: React.ReactNode }) {
  return (
    <Alert tone="success" title="Profile uploaded">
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
