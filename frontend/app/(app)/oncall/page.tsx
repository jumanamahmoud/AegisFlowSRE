"use client";

// On-call (FR-20) and escalation (FR-21). Everyone sees who is on call;
// administrators change the schedules, cover and escalation policies, and
// turn paging on or off.

import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import { useMemo, useState } from "react";

import { browserTimeZone } from "@/components/notifications";
import { MyOncallCard, personName } from "@/components/oncall";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Input, Select } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { formatDateTime, localInputToIso } from "@/lib/format";
import type {
  EscalationPolicy,
  OncallPerson,
  PolicyInput,
  Schedule,
  ScheduleInput,
  StepTarget,
} from "@/lib/types";
import { useQuery } from "@/lib/use-query";

const WEEKDAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

function problem(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.detail : fallback;
}

function allTimeZones(current: string[]): string[] {
  let zones: string[] = [];
  try {
    zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  } catch {
    zones = [];
  }
  return [...new Set([...current.filter(Boolean), "UTC", ...zones])].sort();
}

function handoverText(s: Pick<Schedule, "starts_on" | "handover_time" | "time_zone">): string {
  const day = new Date(`${s.starts_on}T12:00:00Z`).getUTCDay();
  return `${WEEKDAYS[day]} at ${s.handover_time} (${s.time_zone})`;
}

function personLabel(p: OncallPerson): string {
  return p.display_name || p.email || "Someone";
}

export default function OncallPage() {
  const { api } = useAuth();
  const me = useMe();
  const admin = hasRole(me, "admin");
  const schedules = useQuery("schedules", () => api.schedules(28), { intervalMs: 60_000 });
  const policies = useQuery("policies", () => api.policies());
  const people = useQuery("oncall-people", () => api.oncallPeople());
  const services = useQuery("services", () => api.listServices(), { enabled: admin });
  const [adding, setAdding] = useState(false);
  const [addingPolicy, setAddingPolicy] = useState(false);

  const refreshAll = () => Promise.all([schedules.refresh(), policies.refresh()]);
  const zone = browserTimeZone();

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Schedule</h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Who answers when a High or Critical incident comes in. Each schedule hands over once a week to the next person
          in its rotation; cover lets someone else take a shift. If nobody picks an incident up (moves it to
          Mitigating) in time, the escalation policy pages the next step. Times are shown in your time zone
          {zone ? ` (${zone})` : ""}.
        </p>
      </div>

      <PagingSwitch
        policy={policies.data?.find((p) => p.is_default)}
        admin={admin}
        onChanged={() => void policies.refresh()}
      />

      <MyOncallCard />

      <ChannelsCard admin={admin} />

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">Schedules</h2>
          {admin && !adding ? (
            <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
              <Plus aria-hidden /> Add a schedule
            </Button>
          ) : null}
        </div>
        {schedules.error ? <Alert tone="danger">{schedules.error}</Alert> : null}
        {adding && people.data ? (
          <ScheduleForm
            people={people.data}
            onCancel={() => setAdding(false)}
            onSave={async (input) => {
              await api.createSchedule(input);
              setAdding(false);
              await refreshAll();
            }}
          />
        ) : null}
        {!schedules.data ? (
          <p className="text-sm text-muted-foreground" role="status">
            Loading schedules…
          </p>
        ) : schedules.data.length ? (
          schedules.data.map((s) => (
            <ScheduleCard key={s.id} schedule={s} admin={admin} people={people.data ?? []} onChanged={refreshAll} />
          ))
        ) : (
          <p className="text-sm text-muted-foreground">No schedules yet.</p>
        )}
      </section>

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">Escalation policies</h2>
          {admin && !addingPolicy ? (
            <Button size="sm" variant="outline" onClick={() => setAddingPolicy(true)}>
              <Plus aria-hidden /> Add a policy for some services
            </Button>
          ) : null}
        </div>
        {policies.error ? <Alert tone="danger">{policies.error}</Alert> : null}
        {addingPolicy && schedules.data && people.data ? (
          <PolicyForm
            schedules={schedules.data}
            people={people.data}
            services={(services.data ?? []).filter((s) => !s.retired_at).map((s) => s.id)}
            onCancel={() => setAddingPolicy(false)}
            onSave={async (input) => {
              await api.createPolicy(input);
              setAddingPolicy(false);
              await policies.refresh();
            }}
          />
        ) : null}
        {(policies.data ?? []).map((p) => (
          <PolicyCard
            key={p.id}
            policy={p}
            admin={admin}
            schedules={schedules.data ?? []}
            people={people.data ?? []}
            services={(services.data ?? []).filter((s) => !s.retired_at).map((s) => s.id)}
            onChanged={() => void policies.refresh()}
          />
        ))}
      </section>
    </div>
  );
}

// --- how pages reach people (FR-22) -------------------------------------------

function ChannelsCard({ admin }: { admin: boolean }) {
  const { api } = useAuth();
  const channels = useQuery("oncall-channels", () => api.channels());
  const [result, setResult] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const c = channels.data;

  async function test() {
    setTesting(true);
    setResult(null);
    try {
      setResult({ tone: "success", text: (await api.slackTest()).detail });
    } catch (err) {
      setResult({ tone: "danger", text: problem(err, "Couldn't reach Slack.") });
    } finally {
      setTesting(false);
    }
  }

  const slackText = !c
    ? ""
    : !c.slack.configured
      ? "Not set up. Add the Slack tokens to backend/.env (docs/notifications.md)."
      : [
          "Direct messages to the person paged",
          c.slack.channel ? "a message in the incidents channel" : "no incidents channel set (SLACK_CHANNEL)",
          c.slack.buttons ? "Pick up and Move to Review buttons work" : "buttons need SLACK_APP_TOKEN",
        ].join("; ") + ".";

  return (
    <Card>
      <CardHeader title="How pages reach people" description="Besides the bell in the dashboard" />
      <CardBody className="space-y-2 text-sm">
        {channels.error ? <Alert tone="danger">{channels.error}</Alert> : null}
        {!c ? (
          <p className="text-muted-foreground" role="status">
            Checking…
          </p>
        ) : (
          <dl className="grid grid-cols-[5rem_1fr] gap-y-2">
            <dt className="font-medium">Email</dt>
            <dd>{c.email ? "On." : "Not set up: pages show in the dashboard only (SMTP settings in backend/.env)."}</dd>
            <dt className="font-medium">Slack</dt>
            <dd>{slackText}</dd>
            <dt className="font-medium">Texts</dt>
            <dd>
              {c.sms
                ? "On for Critical incidents, to people who added a mobile number and asked for texts on My account."
                : "Not set up (Twilio settings in backend/.env). People can still add their number on My account."}
            </dd>
          </dl>
        )}
        {admin && c?.slack.configured ? (
          <Button size="sm" variant="outline" disabled={testing} onClick={() => void test()}>
            {testing ? "Sending…" : "Send a test to Slack"}
          </Button>
        ) : null}
        {result ? <Alert tone={result.tone}>{result.text}</Alert> : null}
      </CardBody>
    </Card>
  );
}

// --- paging on/off -----------------------------------------------------------

function policyInput(p: EscalationPolicy, changes: Partial<PolicyInput> = {}): PolicyInput {
  return {
    name: p.name,
    enabled: p.enabled,
    steps: p.steps.map((s) => ({ target: s.target, wait_minutes: s.wait_minutes })),
    repeat_last: p.repeat_last,
    service_ids: p.service_ids,
    ...changes,
  };
}

function PagingSwitch({
  policy,
  admin,
  onChanged,
}: {
  policy: EscalationPolicy | undefined;
  admin: boolean;
  onChanged: () => void;
}) {
  const { api } = useAuth();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!policy) return null;
  const on = policy.enabled;

  async function toggle() {
    setConfirming(false);
    setError(null);
    try {
      await api.updatePolicy(policy!.id, policyInput(policy!, { enabled: !on }));
      onChanged();
    } catch (err) {
      setError(problem(err, "Couldn't change paging."));
    }
  }

  return (
    <Alert
      tone={on ? "success" : "warning"}
      title={on ? "Paging is on" : "Paging is off"}
    >
      {on
        ? `High and Critical incidents opened since ${formatDateTime(policy.enabled_at)} page whoever is on call, by email and in the dashboard.`
        : "Nobody is paged. Incidents still show on the dashboard as usual."}
      {admin ? (
        <div className="mt-2">
          <Button size="sm" variant={on ? "outline" : "default"} onClick={() => setConfirming(true)}>
            {on ? "Turn paging off" : "Turn paging on"}
          </Button>
        </div>
      ) : null}
      {error ? <p className="mt-1 text-destructive">{error}</p> : null}
      <ConfirmDialog
        open={confirming}
        title={on ? "Turn paging off?" : "Turn paging on?"}
        confirmLabel={on ? "Turn off" : "Turn on"}
        destructive={on}
        onConfirm={() => void toggle()}
        onCancel={() => setConfirming(false)}
      >
        {on
          ? "Incidents being paged now stop being paged, and new ones won't page anyone."
          : "From now on, every new High or Critical incident pages whoever is on call (email and the dashboard bell), then escalates if nobody picks it up. Older incidents aren't paged."}
      </ConfirmDialog>
    </Alert>
  );
}

// --- schedules ---------------------------------------------------------------

function ScheduleCard({
  schedule: s,
  admin,
  people,
  onChanged,
}: {
  schedule: Schedule;
  admin: boolean;
  people: OncallPerson[];
  onChanged: () => Promise<unknown>;
}) {
  const { api } = useAuth();
  const [editing, setEditing] = useState(false);
  const [covering, setCovering] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = s.on_call_now;

  async function run(work: () => Promise<unknown>, failure: string) {
    setError(null);
    try {
      await work();
      await onChanged();
    } catch (err) {
      setError(problem(err, failure));
    }
  }

  if (editing) {
    return (
      <ScheduleForm
        schedule={s}
        people={people}
        onCancel={() => setEditing(false)}
        onSave={async (input) => {
          await api.updateSchedule(s.id, input);
          setEditing(false);
          await onChanged();
        }}
      />
    );
  }

  return (
    <Card>
      <CardHeader
        title={s.name}
        description={`Hands over ${handoverText(s)}`}
        action={
          admin ? (
            <span className="flex gap-1">
              <Button size="sm" variant="outline" onClick={() => setCovering((c) => !c)}>
                Add cover
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
                Edit
              </Button>
              <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setDeleting(true)}>
                Delete
              </Button>
            </span>
          ) : null
        }
      />
      <CardBody className="space-y-3 text-sm">
        {error ? <Alert tone="danger">{error}</Alert> : null}
        <div className="flex flex-wrap gap-x-8 gap-y-1">
          <p>
            <span className="text-muted-foreground">On call now: </span>
            <span className="font-medium">{personName(now.person)}</span>
            {now.cover ? (
              <Badge tone="info" className="ml-1">
                cover
              </Badge>
            ) : null}
            {now.until ? <span className="text-muted-foreground"> until {formatDateTime(now.until)}</span> : null}
          </p>
          {s.next ? (
            <p>
              <span className="text-muted-foreground">Next: </span>
              <span className="font-medium">{personName(s.next.person)}</span>
              <span className="text-muted-foreground"> from {formatDateTime(s.next.starts_at)}</span>
            </p>
          ) : null}
        </div>
        <p className="text-muted-foreground">
          Rotation: {s.members.length ? s.members.map((m, i) => `${i + 1}. ${m.name}`).join(" · ") : "nobody yet"}
        </p>
        {covering ? (
          <CoverForm
            people={people}
            onCancel={() => setCovering(false)}
            onSave={async (input) => {
              await api.addCover(s.id, input);
              setCovering(false);
              await onChanged();
            }}
          />
        ) : null}
        {s.overrides.length ? (
          <div>
            <p className="font-medium">Cover</p>
            <ul className="divide-y">
              {s.overrides.map((o) => (
                <li key={o.id} className="flex flex-wrap items-baseline justify-between gap-2 py-1">
                  <span>
                    {personName(o.person)}: {formatDateTime(o.starts_at)} – {formatDateTime(o.ends_at)}
                    {o.note ? <span className="text-muted-foreground"> · {o.note}</span> : null}
                  </span>
                  {admin ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Remove cover by ${personName(o.person)}`}
                      onClick={() => void run(() => api.removeCover(o.id), "Couldn't remove the cover.")}
                    >
                      Remove
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <details>
          <summary className="cursor-pointer text-muted-foreground">Next four weeks</summary>
          <table className="mt-2 w-full text-left text-sm">
            <thead className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              <tr>
                <th className="py-1 font-normal">From</th>
                <th className="py-1 font-normal">Until</th>
                <th className="py-1 font-normal">On call</th>
              </tr>
            </thead>
            <tbody>
              {s.shifts.map((sh) => (
                <tr key={sh.starts_at} className="border-t">
                  <td className="py-1">{formatDateTime(sh.starts_at)}</td>
                  <td className="py-1">{formatDateTime(sh.ends_at)}</td>
                  <td className="py-1">
                    {personName(sh.person)}
                    {sh.cover ? (
                      <Badge tone="info" className="ml-1">
                        cover
                      </Badge>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      </CardBody>
      <ConfirmDialog
        open={deleting}
        title={`Delete the ${s.name} schedule?`}
        confirmLabel="Delete"
        destructive
        onConfirm={() => {
          setDeleting(false);
          void run(() => api.deleteSchedule(s.id), "Couldn't delete the schedule.");
        }}
        onCancel={() => setDeleting(false)}
      >
        Its rotation and cover are removed. A schedule an escalation policy pages can&apos;t be deleted.
      </ConfirmDialog>
    </Card>
  );
}

function ScheduleForm({
  schedule,
  people,
  onSave,
  onCancel,
}: {
  schedule?: Schedule;
  people: OncallPerson[];
  onSave: (input: ScheduleInput) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(schedule?.name ?? "");
  const [zone, setZone] = useState(schedule?.time_zone ?? browserTimeZone() ?? "UTC");
  const [startsOn, setStartsOn] = useState(schedule?.starts_on ?? new Date().toISOString().slice(0, 10));
  const [time, setTime] = useState(schedule?.handover_time ?? "09:00");
  const [members, setMembers] = useState<string[]>(schedule?.members.map((m) => m.user_id) ?? []);
  const [adding, setAdding] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const zones = useMemo(() => allTimeZones([zone]), [zone]);
  const byId = new Map(people.map((p) => [p.user_id, p]));
  const memberName = (id: string) =>
    (byId.get(id) && personLabel(byId.get(id)!)) ||
    schedule?.members.find((m) => m.user_id === id)?.name ||
    "Someone no longer here";

  function move(i: number, by: number) {
    setMembers((m) => {
      const next = [...m];
      [next[i], next[i + by]] = [next[i + by], next[i]];
      return next;
    });
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await onSave({ name, time_zone: zone, starts_on: startsOn, handover_time: time.slice(0, 5), members });
    } catch (err) {
      setError(problem(err, "Couldn't save the schedule."));
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader title={schedule ? `Edit ${schedule.name}` : "New schedule"} />
      <CardBody>
        <form className="space-y-4" onSubmit={(e) => void save(e)}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" htmlFor="schedule-name">
              <Input id="schedule-name" required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Time zone of the handover" htmlFor="schedule-zone">
              <Select id="schedule-zone" value={zone} onChange={(e) => setZone(e.target.value)}>
                {zones.map((z) => (
                  <option key={z}>{z}</option>
                ))}
              </Select>
            </Field>
            <Field label="First handover" htmlFor="schedule-starts" hint="Then every 7 days, same day and time">
              <Input
                id="schedule-starts"
                type="date"
                required
                value={startsOn}
                onChange={(e) => setStartsOn(e.target.value)}
              />
            </Field>
            <Field label="Handover time" htmlFor="schedule-time">
              <Input id="schedule-time" type="time" required value={time} onChange={(e) => setTime(e.target.value)} />
            </Field>
          </div>
          <div className="space-y-2">
            <p className="text-sm font-medium">Rotation, one person a week in this order</p>
            {members.length ? (
              <ol className="space-y-1 text-sm">
                {members.map((id, i) => (
                  <li key={id} className="flex items-center gap-2">
                    <span className="w-5 text-muted-foreground">{i + 1}.</span>
                    <span className="flex-1">{memberName(id)}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={i === 0}
                      aria-label={`Move ${memberName(id)} up`}
                      onClick={() => move(i, -1)}
                    >
                      <ArrowUp aria-hidden />
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={i === members.length - 1}
                      aria-label={`Move ${memberName(id)} down`}
                      onClick={() => move(i, 1)}
                    >
                      <ArrowDown aria-hidden />
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={`Remove ${memberName(id)}`}
                      onClick={() => setMembers((m) => m.filter((x) => x !== id))}
                    >
                      <X aria-hidden />
                    </Button>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="text-sm text-muted-foreground">Nobody yet: this schedule pages nobody.</p>
            )}
            <div className="flex items-end gap-2">
              <Field label="Add a person" htmlFor="schedule-add">
                <Select id="schedule-add" value={adding} onChange={(e) => setAdding(e.target.value)}>
                  <option value="">Choose…</option>
                  {people
                    .filter((p) => !members.includes(p.user_id))
                    .map((p) => (
                      <option key={p.user_id} value={p.user_id}>
                        {personLabel(p)}
                      </option>
                    ))}
                </Select>
              </Field>
              <Button
                type="button"
                variant="outline"
                disabled={!adding}
                onClick={() => {
                  setMembers((m) => [...m, adding]);
                  setAdding("");
                }}
              >
                Add
              </Button>
            </div>
          </div>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "Saving…" : "Save schedule"}
            </Button>
          </div>
        </form>
      </CardBody>
    </Card>
  );
}

function CoverForm({
  people,
  onSave,
  onCancel,
}: {
  people: OncallPerson[];
  onSave: (input: { user_id: string; starts_at: string; ends_at: string; note?: string }) => Promise<void>;
  onCancel: () => void;
}) {
  const [who, setWho] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const starts = localInputToIso(from);
    const ends = localInputToIso(to);
    if (!who || !starts || !ends) {
      setError("Choose who covers, and from when until when.");
      return;
    }
    try {
      await onSave({ user_id: who, starts_at: starts, ends_at: ends, note: note.trim() || undefined });
    } catch (err) {
      setError(problem(err, "Couldn't add the cover."));
    }
  }

  return (
    <form className="space-y-3 rounded-md border p-3" onSubmit={(e) => void save(e)} aria-label="Add cover">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Who covers" htmlFor="cover-who">
          <Select id="cover-who" value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="">Choose…</option>
            {people.map((p) => (
              <option key={p.user_id} value={p.user_id}>
                {personLabel(p)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Note (optional)" htmlFor="cover-note">
          <Input id="cover-note" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <Field label="From (your time)" htmlFor="cover-from">
          <Input id="cover-from" type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="Until (your time)" htmlFor="cover-to">
          <Input id="cover-to" type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
      </div>
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit">Add cover</Button>
      </div>
    </form>
  );
}

// --- escalation policies -----------------------------------------------------

function PolicyCard({
  policy: p,
  admin,
  schedules,
  people,
  services,
  onChanged,
}: {
  policy: EscalationPolicy;
  admin: boolean;
  schedules: Schedule[];
  people: OncallPerson[];
  services: string[];
  onChanged: () => void;
}) {
  const { api } = useAuth();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const last = p.steps[p.steps.length - 1];

  if (editing) {
    return (
      <PolicyForm
        policy={p}
        schedules={schedules}
        people={people}
        services={services}
        onCancel={() => setEditing(false)}
        onSave={async (input) => {
          await api.updatePolicy(p.id, input);
          setEditing(false);
          onChanged();
        }}
      />
    );
  }

  return (
    <Card>
      <CardHeader
        title={
          <>
            {p.name}{" "}
            <Badge tone={p.enabled ? "success" : "neutral"} className="ml-1">
              {p.enabled ? "On" : "Off"}
            </Badge>
          </>
        }
        description={p.is_default ? "Every service without its own policy" : `For ${p.service_ids.join(", ")}`}
        action={
          admin ? (
            <span className="flex gap-1">
              <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
                Edit
              </Button>
              {!p.is_default ? (
                <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setDeleting(true)}>
                  Delete
                </Button>
              ) : null}
            </span>
          ) : null
        }
      />
      <CardBody className="text-sm">
        {error ? <Alert tone="danger">{error}</Alert> : null}
        <ol className="space-y-1">
          {p.steps.map((s, i) => (
            <li key={i}>
              <span className="text-muted-foreground">
                {i === 0 ? "Straight away" : `After ${s.pages_after_minutes} min`}:
              </span>{" "}
              page <span className="font-medium">{s.label}</span>
            </li>
          ))}
          {last && p.repeat_last ? (
            <li className="text-muted-foreground">
              Then {last.label} again, {p.repeat_last} more {p.repeat_last === 1 ? "time" : "times"}, every{" "}
              {last.wait_minutes} min, until someone picks it up.
            </li>
          ) : null}
        </ol>
      </CardBody>
      <ConfirmDialog
        open={deleting}
        title={`Delete the ${p.name} policy?`}
        confirmLabel="Delete"
        destructive
        onConfirm={() => {
          setDeleting(false);
          api
            .deletePolicy(p.id)
            .then(onChanged)
            .catch((err: unknown) => setError(problem(err, "Couldn't delete the policy.")));
        }}
        onCancel={() => setDeleting(false)}
      >
        Its services go back to the default policy.
      </ConfirmDialog>
    </Card>
  );
}

function targetValue(t: StepTarget): string {
  return t.kind === "schedule" ? `schedule:${t.schedule_id}` : t.kind === "user" ? `user:${t.user_id}` : "admins";
}

function parseTarget(value: string): StepTarget {
  if (value.startsWith("schedule:")) return { kind: "schedule", schedule_id: value.slice(9) };
  if (value.startsWith("user:")) return { kind: "user", user_id: value.slice(5) };
  return { kind: "admins" };
}

function PolicyForm({
  policy,
  schedules,
  people,
  services,
  onSave,
  onCancel,
}: {
  policy?: EscalationPolicy;
  schedules: Schedule[];
  people: OncallPerson[];
  services: string[];
  onSave: (input: PolicyInput) => Promise<void>;
  onCancel: () => void;
}) {
  const isDefault = !!policy?.is_default;
  const [name, setName] = useState(policy?.name ?? "");
  const [steps, setSteps] = useState(
    policy?.steps.map((s) => ({ target: targetValue(s.target), wait: s.wait_minutes })) ?? [
      { target: schedules[0] ? `schedule:${schedules[0].id}` : "admins", wait: 5 },
    ],
  );
  const [repeat, setRepeat] = useState(policy?.repeat_last ?? 2);
  const [chosen, setChosen] = useState<string[]>(policy?.service_ids ?? []);
  const [enabled, setEnabled] = useState(policy?.enabled ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setStep = (i: number, change: Partial<{ target: string; wait: number }>) =>
    setSteps((all) => all.map((s, j) => (j === i ? { ...s, ...change } : s)));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await onSave({
        name,
        enabled,
        repeat_last: repeat,
        service_ids: isDefault ? [] : chosen,
        steps: steps.map((s) => ({ target: parseTarget(s.target), wait_minutes: s.wait })),
      });
    } catch (err) {
      setError(problem(err, "Couldn't save the policy."));
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader title={policy ? `Edit ${policy.name}` : "New escalation policy"} />
      <CardBody>
        <form className="space-y-4" onSubmit={(e) => void save(e)}>
          <Field label="Name" htmlFor="policy-name">
            <Input id="policy-name" required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <div className="space-y-2">
            <p className="text-sm font-medium">Steps, in order</p>
            {steps.map((s, i) => (
              <div key={i} className="flex flex-wrap items-end gap-2" role="group" aria-label={`Step ${i + 1}`}>
                <span className="pb-2 text-sm text-muted-foreground">{i + 1}.</span>
                <Field label="Page" htmlFor={`step-${i}-target`}>
                  <Select
                    id={`step-${i}-target`}
                    value={s.target}
                    onChange={(e) => setStep(i, { target: e.target.value })}
                  >
                    {schedules.map((sc) => (
                      <option key={sc.id} value={`schedule:${sc.id}`}>
                        {sc.name} on-call
                      </option>
                    ))}
                    <option value="admins">All administrators</option>
                    {people.map((p) => (
                      <option key={p.user_id} value={`user:${p.user_id}`}>
                        {personLabel(p)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Then wait (minutes)" htmlFor={`step-${i}-wait`}>
                  <Input
                    id={`step-${i}-wait`}
                    type="number"
                    min={1}
                    max={120}
                    className="w-24"
                    value={s.wait}
                    onChange={(e) => setStep(i, { wait: Number(e.target.value) })}
                  />
                </Field>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={steps.length === 1}
                  aria-label={`Remove step ${i + 1}`}
                  onClick={() => setSteps((all) => all.filter((_, j) => j !== i))}
                >
                  <X aria-hidden />
                </Button>
              </div>
            ))}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={steps.length >= 6}
              onClick={() => setSteps((all) => [...all, { target: "admins", wait: 10 }])}
            >
              <Plus aria-hidden /> Add a step
            </Button>
          </div>
          <Field label="Repeat the last step" htmlFor="policy-repeat" hint="Extra times, before paging stops">
            <Input
              id="policy-repeat"
              type="number"
              min={0}
              max={10}
              className="w-24"
              value={repeat}
              onChange={(e) => setRepeat(Number(e.target.value))}
            />
          </Field>
          {!isDefault ? (
            <fieldset className="space-y-1">
              <legend className="text-sm font-medium">Services this policy is for</legend>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                {[...new Set([...services, ...chosen])].sort().map((id) => (
                  <label key={id} className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={chosen.includes(id)}
                      onChange={(e) =>
                        setChosen((c) => (e.target.checked ? [...c, id] : c.filter((x) => x !== id)))
                      }
                    />
                    {id}
                  </label>
                ))}
              </div>
            </fieldset>
          ) : null}
          <label className="inline-flex items-center gap-2 text-sm">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            Paging on for this policy (only incidents opened after it&apos;s turned on are paged)
          </label>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "Saving…" : "Save policy"}
            </Button>
          </div>
        </form>
      </CardBody>
    </Card>
  );
}
