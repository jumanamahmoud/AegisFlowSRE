"use client";

// The uploaded system profiles. One is current (the one in the service map);
// older ones are kept for review, and one can be uploaded again to make it
// current. A profile can also be archived, brought back, or deleted for good.
// A profile can only be deleted when no question version was made from it
// and the service map wasn't loaded from it; otherwise it can be archived
// (hidden, and not usable for new questions). The backend enforces both.

import Link from "next/link";
import { useEffect, useState } from "react";

import { MapChangeList, plural } from "@/components/profile-review";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Input } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import type { MapChanges, ProfileRow, ProfileUploadResult } from "@/lib/types";

type Pending = { kind: "archive" | "delete" | "again"; profile: ProfileRow };

export function profileName(p: ProfileRow): string {
  const system = p.summary?.system ?? p.filename ?? "Unreadable profile";
  return p.label ? `${system} “${p.label}”` : system;
}

/** A short fingerprint of a profile's content: identical uploads share it. */
export function fingerprint(sha256: string): string {
  return `#${sha256.slice(0, 7)}`;
}

/** "Version 3", "Versions 1–4", "Versions 2, 5–6". */
export function versionsText(versions: number[]): string {
  const sorted = [...new Set(versions)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    parts.push(j > i + 1 ? `${sorted[i]}–${sorted[j]}` : j === i + 1 ? `${sorted[i]}, ${sorted[j]}` : `${sorted[i]}`);
    i = j + 1;
  }
  return `${sorted.length > 1 ? "Versions" : "Version"} ${parts.join(", ")}`;
}

/** What tells this upload apart from the others in the list. */
function provenance(p: ProfileRow, all: ProfileRow[]): string[] {
  const out: string[] = [];
  const twins = all.filter((o) => o.id !== p.id && o.sha256 === p.sha256);
  if (twins.length) {
    out.push(`Same content as the ${twins.map((o) => formatDateTime(o.uploaded_at)).join(" and ")} upload`);
  }
  if (p.copied_from) {
    const source = all.find((o) => o.id === p.copied_from);
    out.push(`Uploaded again from ${source ? `the ${formatDateTime(source.uploaded_at)} upload` : "an earlier upload"}`);
  }
  return out;
}

/** Why this profile can't be deleted, or null when it can. */
export function deleteBlocker(p: ProfileRow): string | null {
  if (p.in_service_map) return "The service map was loaded from it";
  const used = p.used_by_versions ?? [];
  if (used.length)
    return `Question ${used.length > 1 ? "versions" : "version"} ${used.join(", ")} came from it`;
  return null;
}

export function ProfileList({
  profiles,
  onChanged,
}: {
  profiles: ProfileRow[];
  onChanged: () => Promise<unknown> | void;
}) {
  const { api } = useAuth();
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState<ProfileUploadResult | null>(null);
  const current = profiles.filter((p) => !p.archived_at);
  const archived = profiles.filter((p) => p.archived_at);

  async function act(
    id: string,
    work: () => Promise<unknown>,
    failure: string,
  ) {
    setBusy(id);
    setError(null);
    setAgain(null);
    try {
      await work();
      await onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : failure);
    } finally {
      setBusy(null);
    }
  }

  function row(p: ProfileRow) {
    const name = profileName(p);
    const when = formatDateTime(p.uploaded_at);
    const blocker = deleteBlocker(p);
    const off = busy === p.id;
    return (
      <li
        key={p.id}
        className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2"
      >
        <span className="font-medium">
          {p.summary?.system ?? p.filename ?? "Unreadable profile"}
          {p.label ? (
            <span className="ml-2">“{p.label}”</span>
          ) : (
            <span className="ml-2 font-normal text-muted-foreground italic">no label</span>
          )}
          <span className="ml-2 font-normal text-muted-foreground">
            {p.filename}
            {p.summary
              ? ` · ${plural(p.summary.services, "service", "services")}`
              : ""}
            {p.summary?.notes_chars ? " · with notes" : ""}
          </span>
          {p.in_service_map ? (
            <Badge tone="success" className="ml-2">
              Service map
            </Badge>
          ) : null}
          <span className="block text-xs font-normal text-muted-foreground">
            <span className="font-mono" title="Content fingerprint: identical uploads share it">
              {fingerprint(p.sha256)}
            </span>
            {[
              ...provenance(p, profiles),
              p.used_by_versions?.length ? `${versionsText(p.used_by_versions)} made from it` : "No question versions yet",
            ].map((t) => (
              <span key={t}> · {t}</span>
            ))}
          </span>
          {p.archived_at ? (
            <span className="block text-xs font-normal text-muted-foreground">
              Archived {formatDateTime(p.archived_at)}
              {p.archived_by ? ` by ${p.archived_by}` : ""}
            </span>
          ) : null}
        </span>
        <span className="flex flex-wrap items-baseline gap-3 text-xs text-muted-foreground">
          {when} · {p.uploaded_by}
          <Link
            href={`/triage/profiles/${p.id}`}
            aria-label={`Open ${name} from ${when}`}
            className="text-foreground underline underline-offset-4"
          >
            Open
          </Link>
          {p.archived_at ? (
            <Button
              size="sm"
              variant="outline"
              disabled={off}
              aria-label={`Restore ${name} from ${when}`}
              onClick={() =>
                void act(
                  p.id,
                  () => api.restoreProfile(p.id),
                  "Couldn't restore the profile.",
                )
              }
            >
              Restore
            </Button>
          ) : p.current ? (
            <span className="font-medium text-foreground">Current</span>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={off}
              aria-label={`Upload ${name} from ${when} again`}
              onClick={() => setPending({ kind: "again", profile: p })}
            >
              Upload this again
            </Button>
          )}
          {!p.archived_at && !p.in_service_map && !p.current ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={off}
              aria-label={`Archive ${name} from ${when}`}
              onClick={() => setPending({ kind: "archive", profile: p })}
            >
              Archive
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive"
            disabled={off || !!blocker}
            title={
              blocker
                ? `Can't delete: ${blocker.toLowerCase()}. ${p.in_service_map ? "" : "Archive it instead."}`
                : undefined
            }
            aria-label={`Delete ${name} from ${when}`}
            onClick={() => setPending({ kind: "delete", profile: p })}
          >
            Delete
          </Button>
        </span>
      </li>
    );
  }

  return (
    <Card>
      <CardHeader
        title="Your profiles"
        description="Newest first. The current one is in the service map; older ones are kept for review. To go back to one, upload it again"
      />
      <CardBody className="space-y-3">
        {again ? (
          <Alert tone="success" title={`${profileName(again)} uploaded again`}>
            It&apos;s the current profile now and the service map was loaded
            from it
            {again.import
              ? `: ${again.import.services_created.length + again.import.services_restored.length} services added or brought back, ${again.import.services_updated.length} updated, ${again.import.services_retired.length} retired.`
              : "."}
          </Alert>
        ) : null}
        {error ? (
          <Alert tone="danger" title="That didn't work">
            {error}
          </Alert>
        ) : null}
        {current.length ? (
          <ul className="divide-y text-sm">{current.map(row)}</ul>
        ) : null}
        {archived.length ? (
          <details
            className="rounded-md border px-3 py-1"
            open={!current.length}
          >
            <summary className="cursor-pointer py-1 text-sm text-muted-foreground">
              Archived profiles ({archived.length})
            </summary>
            <ul className="divide-y text-sm">{archived.map(row)}</ul>
          </details>
        ) : null}
      </CardBody>
      {pending?.kind === "archive" ? (
        <ConfirmDialog
          open
          title={`Archive the ${profileName(pending.profile)} profile?`}
          confirmLabel="Archive"
          onConfirm={() => {
            const p = pending.profile;
            setPending(null);
            void act(
              p.id,
              () => api.archiveProfile(p.id),
              "Couldn't archive the profile.",
            );
          }}
          onCancel={() => setPending(null)}
        >
          It moves to &quot;Archived profiles&quot; and can&apos;t be used to
          make new questions. Question versions already made from it, their
          calibration history and the service map don&apos;t change. You can
          restore it at any time.
        </ConfirmDialog>
      ) : null}
      {pending?.kind === "again" ? (
        <UploadAgainDialog
          profile={pending.profile}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            const p = pending.profile;
            setPending(null);
            void act(
              p.id,
              async () => setAgain(await api.uploadProfileAgain(p.id)),
              "Couldn't upload it again.",
            );
          }}
        />
      ) : null}
      {pending?.kind === "delete" ? (
        <DeleteDialog
          profile={pending.profile}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            const p = pending.profile;
            setPending(null);
            void act(
              p.id,
              () => api.deleteProfile(p.id),
              "Couldn't delete the profile.",
            );
          }}
        />
      ) : null}
    </Card>
  );
}

function DeleteDialog({
  profile,
  onConfirm,
  onCancel,
}: {
  profile: ProfileRow;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const name = profileName(profile);
  const [typed, setTyped] = useState("");
  const ready = typed.trim().toLowerCase() === name.trim().toLowerCase();
  return (
    <ConfirmDialog
      open
      destructive
      title={`Delete the ${name} profile for good?`}
      confirmLabel="Delete profile"
      confirmDisabled={!ready}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <div className="space-y-3">
        <p>
          {profile.filename ? `${profile.filename}, ` : ""}uploaded{" "}
          {formatDateTime(profile.uploaded_at)} by {profile.uploaded_by}.{" "}
          <span className="font-medium text-foreground">
            This can&apos;t be undone
          </span>
          : the file and its notes are removed from AegisFlow. The service map
          and the question versions don&apos;t change. The deletion is recorded
          on the audit trail.
        </p>
        <Field label={`Type ${name} to confirm`} htmlFor="confirm-profile-name">
          <Input
            id="confirm-profile-name"
            autoComplete="off"
            placeholder={name}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
        </Field>
      </div>
    </ConfirmDialog>
  );
}

function UploadAgainDialog({
  profile,
  onConfirm,
  onCancel,
}: {
  profile: ProfileRow;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { api } = useAuth();
  const [changes, setChanges] = useState<MapChanges | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  // Read what it would change when the dialog opens.
  useEffect(() => {
    let live = true;
    api
      .profileMapChanges(profile.id)
      .then((c) => live && setChanges(c))
      .catch(
        (err: unknown) =>
          live &&
          setProblem(
            err instanceof ApiError
              ? err.detail
              : "Couldn't read the service map.",
          ),
      );
    return () => {
      live = false;
    };
  }, [api, profile.id]);

  return (
    <ConfirmDialog
      open
      title={`Make ${profileName(profile)} from ${formatDateTime(profile.uploaded_at)} current again?`}
      confirmLabel="Upload again"
      destructive={
        !!changes && (changes.retired.length > 0 || changes.links_removed > 0)
      }
      confirmDisabled={!changes && !problem}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <div className="space-y-2">
        <p>
          It&apos;s saved again as the newest profile and loaded into the
          service map, so triage uses its services and facts straight away. The
          current profile stays for review.
        </p>
        {changes ? (
          <MapChangeList changes={changes} />
        ) : problem ? (
          <Alert tone="warning">
            {problem} The changes can&apos;t be shown.
          </Alert>
        ) : (
          <p role="status">Reading the service map…</p>
        )}
      </div>
    </ConfirmDialog>
  );
}
