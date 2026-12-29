"use client";

// Work that stops an incident from happening again (FR-26): what, who, by when
// and how far it is. Used on the incident and on the Action items page.

import { cn } from "cn";
import Link from "next/link";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Input, Select } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateToLocalInput, type Tone } from "@/lib/format";
import type { ActionItem, ActionItemStatus, ListedActionItem, Person } from "@/lib/types";

export const ITEM_STATUS: Record<ActionItemStatus, { label: string; tone: Tone }> = {
  open: { label: "Open", tone: "neutral" },
  in_progress: { label: "In progress", tone: "info" },
  done: { label: "Done", tone: "success" },
};
const STATUSES = Object.keys(ITEM_STATUS) as ActionItemStatus[];

/** "27 Dec 2026": a day, the same in every time zone. */
export function dayText(day: string): string {
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(
    new Date(`${day}T00:00:00Z`),
  );
}

export function isOverdue(item: Pick<ActionItem, "due_on" | "status">, now: Date = new Date()): boolean {
  return item.status !== "done" && item.due_on < dateToLocalInput(now).slice(0, 10);
}

export function itemOwner(item: ActionItem, people: Person[] | undefined): string {
  return people?.find((p) => p.user_id === item.owner_id)?.display_name || item.owner_email || "Someone no longer here";
}

export interface ItemInput {
  title: string;
  owner_id: string;
  due_on: string;
}

function ItemForm({
  start,
  people,
  onSave,
  onCancel,
}: {
  start: ItemInput;
  people: Person[] | undefined;
  onSave: (input: ItemInput) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(start);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = draft.title.trim().length >= 3 && draft.owner_id && draft.due_on;
  // Someone who can no longer own it can't be kept by accident.
  const known = !people || people.some((p) => p.user_id === draft.owner_id);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await onSave({ ...draft, title: draft.title.trim() });
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't save it.");
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(e) => void save(e)} aria-label="Action item" className="space-y-3 rounded-lg border bg-muted/40 p-4">
      <Field label="What has to be done?" htmlFor="item-title">
        <Input
          id="item-title"
          autoFocus
          maxLength={300}
          value={draft.title}
          onChange={(e) => setDraft({ ...draft, title: e.target.value })}
          placeholder="e.g. Limit how many connections each service can open"
        />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Owner" htmlFor="item-owner" hint="They are told about it.">
          <Select id="item-owner" value={known ? draft.owner_id : ""} onChange={(e) => setDraft({ ...draft, owner_id: e.target.value })}>
            <option value="">Choose a responder</option>
            {(people ?? []).map((p) => (
              <option key={p.user_id} value={p.user_id}>
                {p.display_name || p.email}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Due" htmlFor="item-due">
          <Input id="item-due" type="date" value={draft.due_on} onChange={(e) => setDraft({ ...draft, due_on: e.target.value })} />
        </Field>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" disabled={saving || !ready || !known}>
          {saving ? "Saving…" : "Save"}
        </Button>
        <Button type="button" variant="outline" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

const cell = "px-3 py-3 align-top";

export function ActionItemsTable({
  items,
  people,
  canEdit,
  onChanged,
}: {
  items: (ActionItem | ListedActionItem)[];
  people: Person[] | undefined;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const { api } = useAuth();
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ActionItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listed = items.some((i) => "incident_ref" in i);

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await work();
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : "Couldn't save the change.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <div className="relative overflow-x-auto rounded-lg border">
        <table className="w-full min-w-[34rem] text-left text-sm">
          <thead className="border-b bg-muted/50 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            <tr>
              <th scope="col" className="px-3 py-2">Action</th>
              {listed ? <th scope="col" className="px-3 py-2">Incident</th> : null}
              <th scope="col" className="px-3 py-2">Owner</th>
              <th scope="col" className="px-3 py-2">Due</th>
              <th scope="col" className="px-3 py-2">Status</th>
              {canEdit ? <th scope="col" className="px-3 py-2"><span className="sr-only">Change</span></th> : null}
            </tr>
          </thead>
          <tbody className="divide-y">
            {items.map((item) =>
              editing === item.id ? (
                <tr key={item.id}>
                  <td colSpan={6} className="p-3">
                    <ItemForm
                      start={{ title: item.title, owner_id: item.owner_id, due_on: item.due_on }}
                      people={people}
                      onCancel={() => setEditing(null)}
                      onSave={async (input) => {
                        await api.changeActionItem(item.id, input);
                        setEditing(null);
                        onChanged();
                      }}
                    />
                  </td>
                </tr>
              ) : (
                <tr key={item.id}>
                  <td className={cn(cell, "min-w-40 break-words", item.status === "done" && "text-muted-foreground")}>{item.title}</td>
                  {"incident_ref" in item ? (
                    <td className={cell}>
                      <Link href={`/incidents/${item.incident_id}#postmortem-actions`} className="font-mono text-xs underline underline-offset-4">
                        {item.incident_ref}
                      </Link>
                      <span className="block font-mono text-xs text-muted-foreground">{item.service_id}</span>
                    </td>
                  ) : null}
                  <td className={cell}>{itemOwner(item, people)}</td>
                  <td className={cn(cell, "whitespace-nowrap")}>
                    {dayText(item.due_on)}
                    {isOverdue(item) ? <span className="block text-xs font-medium text-red-700 dark:text-red-300">Overdue</span> : null}
                  </td>
                  <td className={cell}>
                    {canEdit ? (
                      <Select
                        aria-label={`Status of ${item.title}`}
                        className="w-36"
                        disabled={busy}
                        value={item.status}
                        onChange={(e) => {
                          const status = e.target.value as ActionItemStatus;
                          void run(() => api.changeActionItem(item.id, { status }));
                        }}
                      >
                        {STATUSES.map((s) => (
                          <option key={s} value={s}>
                            {ITEM_STATUS[s].label}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <Badge tone={ITEM_STATUS[item.status].tone}>{ITEM_STATUS[item.status].label}</Badge>
                    )}
                  </td>
                  {canEdit ? (
                    <td className={cn(cell, "text-right whitespace-nowrap")}>
                      <Button size="sm" variant="ghost" aria-label={`Edit ${item.title}`} onClick={() => setEditing(item.id)}>
                        Edit
                      </Button>
                      <Button size="sm" variant="ghost" aria-label={`Remove ${item.title}`} onClick={() => setRemoving(item)}>
                        Remove
                      </Button>
                    </td>
                  ) : null}
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
      <ConfirmDialog
        open={!!removing}
        title="Remove this action item?"
        confirmLabel="Remove"
        destructive
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          const item = removing!;
          setRemoving(null);
          void run(() => api.removeActionItem(item.id));
        }}
      >
        “{removing?.title}” is taken off the list. If the work is finished, set it to Done instead.
      </ConfirmDialog>
    </div>
  );
}

/** The incident's own items, with the AI's suggestions a person can take up. */
export function ActionItemsCard({
  incidentId,
  items,
  suggestions,
  people,
  canEdit,
  onChanged,
}: {
  incidentId: string;
  items: ActionItem[];
  suggestions: string[];
  people: Person[] | undefined;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const { api } = useAuth();
  /** The new item's title to start from; null while the form is closed. */
  const [adding, setAdding] = useState<string | null>(null);
  const left = canEdit ? suggestions.filter((s) => !items.some((i) => i.title === s)) : [];
  return (
    <Card id="postmortem-actions" aria-label="Action items" className="scroll-mt-28">
      <CardHeader
        title="Owned action items"
        description="Work that stops this from happening again"
        action={
          canEdit && adding === null ? (
            <Button variant="outline" size="sm" onClick={() => setAdding("")}>
              Add action item
            </Button>
          ) : null
        }
      />
      <CardBody className="space-y-4">
        {adding !== null ? (
          <ItemForm
            key={adding}
            start={{ title: adding, owner_id: "", due_on: "" }}
            people={people}
            onCancel={() => setAdding(null)}
            onSave={async (input) => {
              await api.addActionItem(incidentId, input);
              setAdding(null);
              onChanged();
            }}
          />
        ) : null}
        {items.length ? (
          <ActionItemsTable items={items} people={people} canEdit={canEdit} onChanged={onChanged} />
        ) : (
          <p className="text-sm text-muted-foreground">None yet.</p>
        )}
        {left.length ? (
          <div>
            <h3 className="text-xs font-semibold text-muted-foreground">Suggested by the AI. Add the ones that make sense.</h3>
            <ul className="mt-2 space-y-2 text-sm">
              {left.map((s) => (
                <li key={s} className="flex items-start justify-between gap-3">
                  <span className="min-w-0 break-words">{s}</span>
                  <Button size="sm" variant="outline" aria-label={`Add ${s}`} onClick={() => setAdding(s)}>
                    Add
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </CardBody>
    </Card>
  );
}
