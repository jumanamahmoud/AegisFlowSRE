"use client";

// Schedule: on-call (FR-20), escalation (FR-21) and delivery channels (FR-22). Everyone sees who is on call;
// administrators change the schedules, cover and escalation policies, and
// turn paging on or off.

import { cn } from "cn";
import { ArrowDown, ArrowUp, CalendarPlus, ChevronRight, CircleCheck, CircleOff, Plus, X } from "lucide-react";
import { useMemo, useState } from "react";

import { browserTimeZone } from "@/components/notifications";
import { personName } from "@/components/oncall";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Alert, Field, Input, Select } from "@/components/ui/field";
import { ApiError } from "@/lib/api";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { formatDateTime, formatTimeShort, localInputToIso } from "@/lib/format";
import type {
  EscalationPolicy,
  OnCallPerson,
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
  const [covering, setCovering] = useState(false);

  const refreshAll = () => Promise.all([schedules.refresh(), policies.refresh()]);
  const zone = browserTimeZone();
  const defaultPolicy = policies.data?.find((p) => p.is_default);
  const otherPolicies = (policies.data ?? []).filter((p) => !p.is_default);
  const serviceIds = (services.data ?? []).filter((s) => !s.retired_at).map((s) => s.id);

  return (
    <div className="space-y-8">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Schedule</h1>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            Weekly rotations in your local time zone{zone ? ` (${zone})` : ""}, shift cover, and the High and Critical
            escalation policies. If nobody picks an incident up (moves it to Mitigating) in time, the next step is
            paged.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <PagingPill policy={defaultPolicy} admin={admin} onChanged={() => void policies.refresh()} />
          {admin ? (
            <Button variant="outline" size="lg" className="rounded-lg" onClick={() => setCovering((c) => !c)}>
              <CalendarPlus aria-hidden />
              Add shift cover
            </Button>
          ) : null}
        </div>
      </div>

      {covering && schedules.data && people.data ? (
        <Card>
          <CardHeader title="Add shift cover" description="Someone takes a shift for a while; the rotation carries on after." />
          <CardBody>
            <CoverForm
              schedules={schedules.data}
              people={people.data}
              onCancel={() => setCovering(false)}
              onSave={async (scheduleId, input) => {
                await api.addCover(scheduleId, input);
                setCovering(false);
                await refreshAll();
              }}
            />
          </CardBody>
        </Card>
      ) : null}

      <section aria-label="Rotations" className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-lg font-semibold tracking-tight">Rotations</h2>
          {admin && !adding ? (
            <Button size="sm" variant="ghost" onClick={() => setAdding(true)}>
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
          <div className="grid gap-6 md:grid-cols-2">
            {schedules.data.map((s) => (
              <ScheduleCard key={s.id} schedule={s} admin={admin} people={people.data ?? []} onChanged={refreshAll} />
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No schedules yet.</p>
        )}
      </section>

      <section className="grid items-start gap-6 lg:grid-cols-12">
        <div className="space-y-6 lg:col-span-7">
          {policies.error ? <Alert tone="danger">{policies.error}</Alert> : null}
          {defaultPolicy ? (
            <PolicyCard
              policy={defaultPolicy}
              admin={admin}
              schedules={schedules.data ?? []}
              people={people.data ?? []}
              services={serviceIds}
              onChanged={() => void policies.refresh()}
            />
          ) : null}
          {otherPolicies.map((p) => (
            <PolicyCard
              key={p.id}
              policy={p}
              admin={admin}
              schedules={schedules.data ?? []}
              people={people.data ?? []}
              services={serviceIds}
              onChanged={() => void policies.refresh()}
            />
          ))}
          {addingPolicy && schedules.data && people.data ? (
            <PolicyForm
              schedules={schedules.data}
              people={people.data}
              services={serviceIds}
              onCancel={() => setAddingPolicy(false)}
              onSave={async (input) => {
                await api.createPolicy(input);
                setAddingPolicy(false);
                await policies.refresh();
              }}
            />
          ) : admin ? (
            <Button size="sm" variant="ghost" onClick={() => setAddingPolicy(true)}>
              <Plus aria-hidden /> Add a policy for some services
            </Button>
          ) : null}
        </div>
        <div className="space-y-3 lg:col-span-5">
          <h2 className="text-lg font-semibold tracking-tight">Delivery channels</h2>
          <ChannelsCard admin={admin} />
        </div>
      </section>
    </div>
  );
}

// --- how pages reach people (FR-22) -------------------------------------------

function ChannelPill({ tone, children }: { tone: "success" | "warning" | "neutral"; children: React.ReactNode }) {
  return <Badge tone={tone}>{children}</Badge>;
}

function ChannelRow({
  name,
  detail,
  pill,
}: {
  name: string;
  detail: React.ReactNode;
  pill: React.ReactNode;
}) {
  return (
    <li className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0">
        <p className="font-semibold">{name}</p>
        <p className="text-sm text-muted-foreground">{detail}</p>
      </div>
      <span className="shrink-0">{pill}</span>
    </li>
  );
}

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

  const off = <ChannelPill tone="neutral">Not set up</ChannelPill>;
  return (
    <Card aria-label="Delivery channels">
      <CardBody className="space-y-3 pt-5 text-sm">
        {channels.error ? <Alert tone="danger">{channels.error}</Alert> : null}
        {!c ? (
          <p className="text-muted-foreground" role="status">
            Checking…
          </p>
        ) : (
          <ul className="divide-y">
            <ChannelRow
              name={c.slack.buttons ? "Slack (Socket Mode)" : "Slack"}
              detail={
                !c.slack.configured
                  ? "Add the Slack tokens to backend/.env (docs/notifications.md)."
                  : [
                      "DM to the person paged",
                      c.slack.channel ? "#incidents channel" : "no incidents channel set (SLACK_CHANNEL)",
                      c.slack.buttons ? "with Pick up button" : "buttons need SLACK_APP_TOKEN",
                    ].join(" + ")
              }
              pill={
                !c.slack.configured ? (
                  off
                ) : c.slack.buttons && c.slack.channel ? (
                  <ChannelPill tone="success">Connected</ChannelPill>
                ) : (
                  <ChannelPill tone="warning">Partly set up</ChannelPill>
                )
              }
            />
            <ChannelRow
              name="Email (SMTP)"
              detail={c.email ? "Sent to everyone paged" : "Pages show in the dashboard only (SMTP settings in backend/.env)."}
              pill={c.email ? <ChannelPill tone="success">Connected</ChannelPill> : off}
            />
            <ChannelRow
              name="Twilio SMS"
              detail={
                c.sms
                  ? `Critical pages only, to people who asked for texts on My account${
                      c.sms_account === "trial" ? " · trial account limits apply" : ""
                    }`
                  : "Twilio settings in backend/.env. People can still add their number on My account."
              }
              pill={
                !c.sms ? (
                  off
                ) : c.sms_account === "trial" ? (
                  <ChannelPill tone="warning">Trial</ChannelPill>
                ) : (
                  <ChannelPill tone="success">Connected</ChannelPill>
                )
              }
            />
          </ul>
        )}
        {admin && c?.slack.configured ? (
          <div className="border-t pt-3">
            <Button size="sm" variant="outline" disabled={testing} onClick={() => void test()}>
              {testing ? "Sending…" : "Send a test to Slack"}
            </Button>
          </div>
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

function PagingPill({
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

  const look = cn(
    "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ring-1 ring-inset",
    on
      ? "bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-200 dark:ring-emerald-800"
      : "bg-muted text-muted-foreground ring-border",
  );
  const title = on
    ? `High and Critical incidents opened since ${formatDateTime(policy.enabled_at)} page whoever is on call.`
    : "Nobody is paged. Incidents still show on the dashboard as usual.";
  const content = (
    <>
      {on ? <CircleCheck className="size-3.5" aria-hidden /> : <CircleOff className="size-3.5" aria-hidden />}
      {on ? "Paging enabled" : "Paging off"}
    </>
  );
  return (
    <span className="flex flex-col items-end gap-1">
      {admin ? (
        <button
          type="button"
          className={cn(look, "cursor-pointer hover:opacity-80")}
          title={`${title} Click to turn paging ${on ? "off" : "on"}.`}
          aria-label={on ? "Paging enabled: turn paging off" : "Paging off: turn paging on"}
          onClick={() => setConfirming(true)}
        >
          {content}
        </button>
      ) : (
        <span className={look} title={title} role="status">
          {content}
        </span>
      )}
      {error ? <span className="text-xs text-destructive">{error}</span> : null}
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
          : "From now on, every new High or Critical incident pages whoever is on call, then escalates if nobody picks it up. Older incidents aren't paged."}
      </ConfirmDialog>
    </span>
  );
}

// --- schedules ---------------------------------------------------------------

const CHANNEL_NAMES = { slack: "Slack", email: "Email", sms: "SMS" } as const;

function channelText(p: OnCallPerson | null | undefined): string {
  if (!p) return "";
  const list = (p.channels ?? []).map((c) => CHANNEL_NAMES[c]);
  return list.length ? list.join(" · ") : "Dashboard bell only";
}

function PersonTile({
  label,
  person,
  sub,
}: {
  label: string;
  person: OnCallPerson | null | undefined;
  sub: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1 rounded-lg bg-muted/60 p-4">
      <span className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{label}</span>
      <span className={cn("font-semibold", !person && "text-muted-foreground")}>{personName(person)}</span>
      <span className="font-mono text-xs text-muted-foreground">{sub}</span>
    </div>
  );
}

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
      <div className="md:col-span-2">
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
      </div>
    );
  }

  const status = !now.person ? (
    <Badge tone="neutral">Nobody on call</Badge>
  ) : now.cover ? (
    <Badge tone="neutral">Cover active</Badge>
  ) : (
    <Badge tone="info">Active</Badge>
  );

  return (
    <section aria-label={s.name} className="flex flex-col gap-4 rounded-xl border bg-card p-5 shadow-xs">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-base font-semibold tracking-tight">{s.name}</h3>
          <p className="font-mono text-xs text-muted-foreground">
            Handover {handoverText(s)} · {s.members.length} {s.members.length === 1 ? "person" : "people"}
          </p>
        </div>
        {status}
      </div>
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <PersonTile
          label={now.cover ? "On call now (cover)" : "On call now"}
          person={now.person}
          sub={
            now.cover && now.covering_for
              ? `Covering for ${now.covering_for.name}`
              : now.until
                ? `${channelText(now.person)} · until ${formatTimeShort(now.until)}`
                : channelText(now.person)
          }
        />
        <PersonTile
          label="Next"
          person={s.next?.person}
          sub={s.next ? `From ${formatDateTime(s.next.starts_at)}` : "Nobody else in the rotation"}
        />
      </div>
      <details className="group text-sm">
        <summary className="flex cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight className="size-4 transition-transform group-open:rotate-90" aria-hidden />
          Rotation, cover and the next four weeks
        </summary>
        <div className="mt-3 space-y-3">
          <p>
            <span className="text-muted-foreground">Rotation: </span>
            {s.members.length ? s.members.map((m, i) => `${i + 1}. ${m.name}`).join(" · ") : "nobody yet"}
          </p>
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
          <table className="w-full text-left text-sm">
            <thead className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              <tr>
                <th className="py-1 font-semibold">From</th>
                <th className="py-1 font-semibold">Until</th>
                <th className="py-1 font-semibold">On call</th>
              </tr>
            </thead>
            <tbody>
              {s.shifts.map((sh) => (
                <tr key={sh.starts_at} className="border-t">
                  <td className="py-1 font-mono text-xs">{formatDateTime(sh.starts_at)}</td>
                  <td className="py-1 font-mono text-xs">{formatDateTime(sh.ends_at)}</td>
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
        </div>
      </details>
      {admin ? (
        <div className="flex gap-1 border-t pt-3">
          <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
            Edit
          </Button>
          <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setDeleting(true)}>
            Delete
          </Button>
        </div>
      ) : null}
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
    </section>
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
  schedules,
  people,
  onSave,
  onCancel,
}: {
  schedules: Schedule[];
  people: OncallPerson[];
  onSave: (
    scheduleId: string,
    input: { user_id: string; starts_at: string; ends_at: string; note?: string },
  ) => Promise<void>;
  onCancel: () => void;
}) {
  const [schedule, setSchedule] = useState(schedules.length === 1 ? schedules[0].id : "");
  const [who, setWho] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const starts = localInputToIso(from);
    const ends = localInputToIso(to);
    if (!schedule || !who || !starts || !ends) {
      setError("Choose the schedule, who covers, and from when until when.");
      return;
    }
    try {
      await onSave(schedule, { user_id: who, starts_at: starts, ends_at: ends, note: note.trim() || undefined });
    } catch (err) {
      setError(problem(err, "Couldn't add the cover."));
    }
  }

  return (
    <form className="space-y-3" onSubmit={(e) => void save(e)} aria-label="Add cover">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Schedule" htmlFor="cover-schedule">
          <Select id="cover-schedule" value={schedule} onChange={(e) => setSchedule(e.target.value)}>
            <option value="">Choose…</option>
            {schedules.map((sc) => (
              <option key={sc.id} value={sc.id}>
                {sc.name}
              </option>
            ))}
          </Select>
        </Field>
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

  const two = (n: number) => String(n).padStart(2, "0");
  const title = p.is_default ? "Default escalation policy (High & Critical)" : p.name;
  return (
    <section aria-label={title} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            {title}
            {!p.enabled ? <Badge tone="neutral">Off</Badge> : null}
          </h2>
          <p className="text-sm text-muted-foreground">
            {p.is_default ? `${p.name}: every service without its own policy` : `For ${p.service_ids.join(", ")}`}
          </p>
        </div>
        {admin ? (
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
        ) : null}
      </div>
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <div className="overflow-hidden rounded-xl border bg-card shadow-xs">
        <table className="w-full text-left text-sm">
          <thead className="border-b bg-muted/60 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            <tr>
              <th scope="col" className="px-4 py-2.5">
                Step
              </th>
              <th scope="col" className="px-4 py-2.5">
                Target
              </th>
              <th scope="col" className="px-4 py-2.5">
                Wait time
              </th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {p.steps.map((s, i) => {
              const isLast = i === p.steps.length - 1;
              return (
                <tr key={i}>
                  <td className="px-4 py-3.5 font-mono tabular-nums">{two(i + 1)}</td>
                  <td className="px-4 py-3.5">{s.label}</td>
                  <td className="px-4 py-3.5 font-mono text-xs text-muted-foreground tabular-nums">
                    {i === 0 ? "Immediate" : `After ${s.pages_after_minutes} min`}
                    {isLast && last && p.repeat_last
                      ? ` (repeats ×${p.repeat_last} every ${last.wait_minutes}m)`
                      : ""}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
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
    </section>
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
