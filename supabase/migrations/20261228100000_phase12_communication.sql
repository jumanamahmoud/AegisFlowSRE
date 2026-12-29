-- =============================================================================
-- AegisFlow — Phase 12 (module 12): status updates and postmortems (FR-25, FR-26)
-- =============================================================================
-- incident_updates          what people were told about an incident, once a
--                           responder published it. Drafts are never stored
-- postmortems               one per incident; it has to be published before the
--                           incident can be closed
-- action_items              what has to be done so it doesn't happen again: an
--                           owner, a due date and how far it is
-- communication_reminders   which reminders were already given, so nobody gets
--                           the same one twice
-- user_roles.status_emails  people who asked for status updates by email
--
-- Safe to run more than once. Paste into Dashboard → SQL Editor → Run.
-- =============================================================================

create table if not exists public.incident_updates (
  id                 uuid primary key default gen_random_uuid(),
  incident_id        uuid not null references public.incidents (id) on delete cascade,
  state              text not null check (state in ('investigating', 'fixing', 'watching', 'resolved')),
  body               text not null check (char_length(body) between 1 and 1000),
  -- The services this update is about, as shown on the status page.
  service_ids        text[] not null check (cardinality(service_ids) > 0),
  ai_drafted         boolean not null default false,
  published_at       timestamptz not null default now(),
  published_by       uuid not null,
  published_by_email text
);
create index if not exists incident_updates_incident_idx on public.incident_updates (incident_id, published_at desc);
create index if not exists incident_updates_published_idx on public.incident_updates (published_at desc);

create table if not exists public.postmortems (
  incident_id        uuid primary key references public.incidents (id) on delete cascade,
  status             text not null default 'draft' check (status in ('draft', 'published')),
  -- Goes up with every save, so two people can't overwrite each other unseen.
  version            integer not null default 1,
  summary            text not null default '',
  impact             text not null default '',
  timeline           text not null default '',
  root_cause         text not null default '',
  fix                text not null default '',
  went_well          text not null default '',
  improve            text not null default '',
  -- Titles the AI suggests; one becomes an action item only when a person adds it.
  suggested_actions  jsonb not null default '[]'::jsonb,
  -- Which model drafted it; null when no AI was used.
  drafted_by_model   text,
  created_at         timestamptz not null default now(),
  created_by         text not null,
  updated_at         timestamptz not null default now(),
  updated_by         text not null,
  published_at       timestamptz,
  published_by       text
);

create table if not exists public.action_items (
  id                  uuid primary key default gen_random_uuid(),
  incident_id         uuid not null references public.incidents (id) on delete cascade,
  title               text not null check (char_length(title) between 1 and 300),
  owner_id            uuid not null,
  owner_email         text,
  due_on              date not null,
  status              text not null default 'open' check (status in ('open', 'in_progress', 'done')),
  created_at          timestamptz not null default now(),
  created_by          text not null,
  updated_at          timestamptz not null default now(),
  updated_by          text not null,
  done_at             timestamptz,
  -- When its owner was told it is overdue; cleared when the date or owner changes.
  overdue_notified_at timestamptz
);
create index if not exists action_items_incident_idx on public.action_items (incident_id, created_at);
create index if not exists action_items_due_idx on public.action_items (due_on) where status <> 'done';

create table if not exists public.communication_reminders (
  incident_id  uuid not null references public.incidents (id) on delete cascade,
  kind         text not null check (kind in ('picked_up', 'review', 'quiet')),
  -- What it reminds about: when it was picked up, moved to Review, or last updated.
  anchor       timestamptz not null,
  sent_at      timestamptz not null default now(),
  primary key (incident_id, kind, anchor)
);

alter table public.user_roles
  add column if not exists status_emails boolean not null default false;

-- Only the backend (service role) reads and writes these.
alter table public.incident_updates        enable row level security;
alter table public.postmortems             enable row level security;
alter table public.action_items            enable row level security;
alter table public.communication_reminders enable row level security;
revoke all on public.incident_updates, public.postmortems, public.action_items,
              public.communication_reminders from anon, authenticated;

notify pgrst, 'reload schema';
