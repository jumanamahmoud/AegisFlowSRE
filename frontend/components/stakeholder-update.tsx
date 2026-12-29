"use client";

// Telling people who aren't engineers what is going on (FR-25). The AI drafts,
// a person changes and posts it. Posted updates show on the Status page.

import Link from "next/link";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Select, Textarea } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { formatDateTime, UPDATE_STATES, type Tone } from "@/lib/format";
import type { Incident, IncidentUpdate, UpdateState } from "@/lib/types";

const TONES: Record<UpdateState, Tone> = { investigating: "danger", fixing: "warning", watching: "info", resolved: "success" };
const MAX = 1000;

/** Updates as people see them, newest first. */
export function UpdateList({
  updates,
  byline,
}: {
  updates: Pick<IncidentUpdate, "id" | "state" | "body" | "published_at">[];
  /** Who posted it: only on the incident, never on the Status page. */
  byline?: (id: string) => string | null;
}) {
  return (
    <ol className="space-y-4">
      {updates.map((u) => (
        <li key={u.id} className="space-y-1 text-sm">
          <p className="flex flex-wrap items-center gap-2">
            <Badge tone={TONES[u.state]}>{UPDATE_STATES[u.state]}</Badge>
            <time dateTime={u.published_at} className="text-xs text-muted-foreground">
              {formatDateTime(u.published_at)}
              {byline?.(u.id) ? ` · ${byline(u.id)}` : ""}
            </time>
          </p>
          <p className="break-words whitespace-pre-line">{u.body}</p>
        </li>
      ))}
    </ol>
  );
}

export function StakeholderUpdateCard({
  incident,
  updates,
  services,
  emailReaders,
  canPublish,
  nameOf,
  onChanged,
}: {
  incident: Pick<Incident, "id" | "status">;
  /** Newest first. */
  updates: IncidentUpdate[];
  /** The services an update can be about. */
  services: string[];
  emailReaders: number;
  canPublish: boolean;
  nameOf: (email: string | null) => string;
  onChanged: () => void;
}) {
  const { api } = useAuth();
  const finished = incident.status === "resolved" || incident.status === "closed";
  const latest = updates[0];
  const usual: UpdateState = finished ? "resolved" : latest && latest.state !== "resolved" ? latest.state : "investigating";
  const [picked, setPicked] = useState<UpdateState | null>(null);
  const [left, setLeft] = useState<string[]>([]);
  const [text, setText] = useState("");
  /** The draft the text started from. */
  const [draft, setDraft] = useState<{ text: string; ai: boolean } | null>(null);
  const [busy, setBusy] = useState<"draft" | "post" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [posted, setPosted] = useState(false);
  const [replace, setReplace] = useState(false);
  const allowed = (Object.keys(UPDATE_STATES) as UpdateState[]).filter((s) =>
    incident.status === "closed" ? s === "resolved" : finished || s !== "resolved",
  );
  const state = picked && allowed.includes(picked) ? picked : usual;
  const about = services.filter((s) => !left.includes(s));
  const own = !!text.trim() && text !== draft?.text;

  async function run(kind: "draft" | "post", work: () => Promise<void>) {
    setBusy(kind);
    setError(null);
    setPosted(false);
    try {
      await work();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : kind === "draft" ? "Couldn't draft an update." : "Couldn't post the update.");
    } finally {
      setBusy(null);
    }
  }
  const write = () =>
    run("draft", async () => {
      const made = await api.draftUpdate(incident.id, { state, service_ids: about });
      setDraft(made);
      setText(made.text);
    });
  const post = () =>
    run("post", async () => {
      await api.publishUpdate(incident.id, { state, service_ids: about, body: text.trim(), ai_drafted: !!draft?.ai });
      setText("");
      setDraft(null);
      setPicked(null);
      setPosted(true);
      onChanged();
    });

  return (
    <Card id="postmortem-update" aria-label="Stakeholder update" className="scroll-mt-28">
      <CardHeader
        title="Stakeholder update"
        description="For the Status page, in words anyone understands"
      />
      <CardBody className="space-y-4">
        {incident.status === "open" ? (
          <p className="text-sm text-muted-foreground">Pick the incident up first. Then you can tell people about it here.</p>
        ) : canPublish ? (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void post();
            }}
          >
            <Field label="Where things stand" htmlFor="update-state">
              <Select id="update-state" value={state} onChange={(e) => setPicked(e.target.value as UpdateState)}>
                {allowed.map((s) => (
                  <option key={s} value={s}>
                    {UPDATE_STATES[s]}
                  </option>
                ))}
              </Select>
            </Field>
            {services.length > 1 ? (
              <fieldset className="space-y-1.5">
                <legend className="text-sm font-medium">Services it is about</legend>
                {services.map((s) => (
                  <label key={s} className="flex items-center gap-2 font-mono text-xs">
                    <input
                      type="checkbox"
                      checked={!left.includes(s)}
                      onChange={(e) => setLeft(e.target.checked ? left.filter((x) => x !== s) : [...left, s])}
                    />
                    {s}
                  </label>
                ))}
              </fieldset>
            ) : null}
            <Field
              label="Update"
              htmlFor="update-text"
              hint={
                draft?.ai === false
                  ? "The AI wasn't available, so this is a standard sentence. Add what you know."
                  : draft
                    ? "Drafted by the AI. Check it before you post it."
                    : "What people may notice, and what you are doing about it."
              }
            >
              <Textarea id="update-text" rows={5} maxLength={MAX} value={text} onChange={(e) => setText(e.target.value)} />
            </Field>
            {error ? <Alert tone="danger">{error}</Alert> : null}
            {posted ? <Alert tone="success">Posted to the Status page.</Alert> : null}
            <Button
              type="button"
              variant="secondary"
              className="w-full"
              disabled={!!busy || !about.length}
              onClick={() => (own ? setReplace(true) : void write())}
            >
              {busy === "draft" ? "Drafting…" : draft ? "Draft again" : "Draft an update with AI"}
            </Button>
            <Button type="submit" variant="outline" className="w-full" disabled={!!busy || !about.length || text.trim().length < 10}>
              {busy === "post" ? "Posting…" : "Approve & post to status page"}
            </Button>
            {emailReaders ? (
              <p className="text-xs text-muted-foreground">
                Also emailed to {emailReaders} {emailReaders === 1 ? "person" : "people"} who asked for updates.
              </p>
            ) : null}
          </form>
        ) : (
          <p className="text-sm text-muted-foreground">Only the responder working on this incident can post updates.</p>
        )}
        <div className="border-t pt-4">
          <div className="mb-3 flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold">Posted so far</h3>
            <Link href="/status" className="text-xs underline underline-offset-4">
              Open the Status page
            </Link>
          </div>
          {updates.length ? (
            <UpdateList updates={updates} byline={(id) => nameOf(updates.find((u) => u.id === id)!.published_by_email)} />
          ) : (
            <p className="text-sm text-muted-foreground">Nothing yet, so the Status page doesn&apos;t mention this incident.</p>
          )}
        </div>
      </CardBody>
      <ConfirmDialog
        open={replace}
        title="Replace what you wrote?"
        confirmLabel="Replace it"
        onCancel={() => setReplace(false)}
        onConfirm={() => {
          setReplace(false);
          void write();
        }}
      >
        The new draft takes the place of your text.
      </ConfirmDialog>
    </Card>
  );
}
