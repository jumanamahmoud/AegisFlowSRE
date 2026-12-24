-- =============================================================================
-- AegisFlow — Phase 11 (module 11): actions with approval (FR-19, FR-24, FR-23)
-- =============================================================================
-- service_actions    what may be done to each service, set by administrators:
--                    roll back or restart, where the request is sent, and
--                    whether a second responder must approve it
-- action_requests    every time one was asked for on an incident: the test run,
--                    who asked, who approved, what happened, and whether the
--                    problem was gone afterwards
-- runbooks.actions   the actions a runbook recommends
--
-- AegisFlow never holds commands or passwords here: it asks the company's own
-- tool, and secrets stay in backend/.env.
-- Safe to run more than once. Paste into Dashboard → SQL Editor → Run.
-- =============================================================================

create table if not exists public.service_actions (
  id          uuid primary key default gen_random_uuid(),
  service_id  text not null,
  kind        text not null check (kind in ('rollback', 'restart')),
  -- webhook: {"url": …}   github: {"repo": …, "workflow": …, "ref": …}
  channel     text not null check (channel in ('webhook', 'github')),
  target      jsonb not null check (jsonb_typeof(target) = 'object'),
  -- confirm: the responder on the incident confirms it. second: another responder approves it.
  approval    text not null default 'second' check (approval in ('confirm', 'second')),
  enabled     boolean not null default true,
  created_at  timestamptz not null default now(),
  created_by  text not null,
  updated_at  timestamptz not null default now(),
  updated_by  text not null,
  unique (service_id, kind)
);

create table if not exists public.action_requests (
  id                 uuid primary key default gen_random_uuid(),
  incident_id        uuid not null references public.incidents (id) on delete cascade,
  action_id          uuid references public.service_actions (id) on delete set null,
  -- Copied from the action, so what was approved is what runs.
  service_id         text not null,
  kind               text not null check (kind in ('rollback', 'restart')),
  channel            text not null check (channel in ('webhook', 'github')),
  target             jsonb not null,
  approval           text not null check (approval in ('confirm', 'second')),
  from_version       text,
  to_version         text,
  test_run           jsonb not null,
  reason             text not null,
  runbook_id         uuid references public.runbooks (id) on delete set null,
  status             text not null default 'pending' check (status in
                       ('pending', 'running', 'succeeded', 'failed', 'unknown', 'rejected', 'cancelled', 'expired')),
  requested_by       uuid not null,
  requested_by_email text,
  requested_at       timestamptz not null default now(),
  expires_at         timestamptz not null,
  decided_by         uuid,
  decided_by_email   text,
  decided_at         timestamptz,
  decision_note      text,
  started_at         timestamptz,
  -- No result by then: unknown, and a person has to look.
  deadline_at        timestamptz,
  finished_at        timestamptz,
  result             text,
  run_id             text,
  run_url            text,
  -- When to run the runbook's checks again, and what they said.
  check_at           timestamptz,
  follow_up          jsonb,
  slack_messages     jsonb not null default '[]'::jsonb
);

create index if not exists action_requests_incident_idx on public.action_requests (incident_id, requested_at desc);
create index if not exists action_requests_check_idx on public.action_requests (check_at) where check_at is not null;
-- Never two at once on a service, whoever clicks and however often.
create unique index if not exists action_requests_one_active
  on public.action_requests (service_id) where status in ('pending', 'running');

alter table public.runbooks
  add column if not exists actions text[] not null default '{}'
    check (actions <@ array['rollback', 'restart']::text[]);

-- Only the backend (service role) reads and writes these.
alter table public.service_actions enable row level security;
alter table public.action_requests enable row level security;
revoke all on public.service_actions, public.action_requests from anon, authenticated;

notify pgrst, 'reload schema';
