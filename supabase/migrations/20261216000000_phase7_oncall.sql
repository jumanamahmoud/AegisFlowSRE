-- Phase 7: on-call schedules (FR-20) and escalation policies (FR-21).
--
-- * user_roles.time_zone     each person's time zone, detected by their browser
-- * oncall_schedules         weekly rotations: an ordered list of people, a
--                            handover day and time, and the schedule's time zone
-- * oncall_overrides         one-off cover ("Sam covers 20-22 Dec")
-- * escalation_policies      who is paged, in which order and how long to wait
--                            for someone to pick the incident up
-- * incident_pages           each incident's paging state, so escalation
--                            survives a restart
-- * notifications            what a person was paged about (the dashboard bell)
--
-- The backend uses the service-role key; nothing here is readable with the
-- anon or authenticated keys.

alter table public.user_roles
    add column if not exists time_zone text;

create table if not exists public.oncall_schedules (
    id            uuid        primary key default gen_random_uuid(),
    name          text        not null unique check (char_length(name) between 1 and 60),
    time_zone     text        not null default 'UTC',
    -- The first handover; it repeats every 7 days at the same local time.
    starts_on     date        not null default current_date,
    handover_time time        not null default '09:00',
    -- Ordered user ids; one person per week, in turn.
    members       uuid[]      not null default '{}',
    created_at    timestamptz not null default now(),
    updated_at    timestamptz not null default now(),
    updated_by    text
);

create table if not exists public.oncall_overrides (
    id          uuid        primary key default gen_random_uuid(),
    schedule_id uuid        not null references public.oncall_schedules (id) on delete cascade,
    user_id     uuid        not null,
    starts_at   timestamptz not null,
    ends_at     timestamptz not null,
    note        text,
    created_at  timestamptz not null default now(),
    created_by  text,
    check (ends_at > starts_at)
);
create index if not exists oncall_overrides_schedule_idx on public.oncall_overrides (schedule_id, ends_at);

create table if not exists public.escalation_policies (
    id          uuid        primary key default gen_random_uuid(),
    name        text        not null unique check (char_length(name) between 1 and 60),
    is_default  boolean     not null default false,
    -- Paging only happens while this is on (off until an administrator turns it on).
    enabled     boolean     not null default false,
    -- When it was last turned on: only incidents opened after this are paged,
    -- so turning paging on never pages for old incidents.
    enabled_at  timestamptz,
    -- [{"target": {"kind": "schedule", "schedule_id": "..."} | {"kind": "admins"}
    --              | {"kind": "user", "user_id": "..."}, "wait_minutes": 5}, ...]
    steps       jsonb       not null default '[]',
    -- How many more times the last step is repeated before paging stops.
    repeat_last integer     not null default 2 check (repeat_last between 0 and 10),
    -- Services this policy is for; the default policy covers every other service.
    service_ids text[]      not null default '{}',
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now(),
    updated_by  text
);
create unique index if not exists escalation_policies_one_default
    on public.escalation_policies (is_default) where is_default;

create table if not exists public.incident_pages (
    incident_id    uuid        primary key references public.incidents (id) on delete cascade,
    policy_id      uuid        references public.escalation_policies (id) on delete set null,
    -- Index into the policy's steps, and how many times the last step was repeated.
    step           integer     not null default 0,
    round          integer     not null default 0,
    status         text        not null default 'active'
                   check (status in ('active', 'acknowledged', 'stopped', 'exhausted')),
    started_at     timestamptz not null default now(),
    last_paged_at  timestamptz,
    next_due_at    timestamptz,
    -- Who was paged at the current step.
    paged_user_ids uuid[]      not null default '{}',
    stopped_at     timestamptz,
    stopped_reason text
);
create index if not exists incident_pages_due_idx on public.incident_pages (next_due_at) where status = 'active';

create table if not exists public.notifications (
    id          uuid        primary key default gen_random_uuid(),
    user_id     uuid        not null,
    incident_id uuid        references public.incidents (id) on delete cascade,
    kind        text        not null default 'page',
    title       text        not null,
    body        text,
    created_at  timestamptz not null default now(),
    read_at     timestamptz
);
create index if not exists notifications_user_idx on public.notifications (user_id, created_at desc);

-- Two empty rotations and the default policy: Primary after 0 minutes,
-- Secondary after 5, then all administrators after 15, repeated twice more
-- 10 minutes apart. Paging stays off until an administrator turns it on.
insert into public.oncall_schedules (name) values ('Primary'), ('Secondary')
on conflict (name) do nothing;

insert into public.escalation_policies (name, is_default, enabled, steps, repeat_last)
select 'Default', true, false,
       jsonb_build_array(
           jsonb_build_object('target', jsonb_build_object('kind', 'schedule', 'schedule_id', p.id), 'wait_minutes', 5),
           jsonb_build_object('target', jsonb_build_object('kind', 'schedule', 'schedule_id', s.id), 'wait_minutes', 10),
           jsonb_build_object('target', jsonb_build_object('kind', 'admins'), 'wait_minutes', 10)),
       2
from public.oncall_schedules p, public.oncall_schedules s
where p.name = 'Primary' and s.name = 'Secondary'
  and not exists (select 1 from public.escalation_policies where is_default);

alter table public.oncall_schedules    enable row level security;
alter table public.oncall_overrides    enable row level security;
alter table public.escalation_policies enable row level security;
alter table public.incident_pages      enable row level security;
alter table public.notifications       enable row level security;
revoke all on public.oncall_schedules, public.oncall_overrides, public.escalation_policies,
              public.incident_pages, public.notifications from anon, authenticated;
