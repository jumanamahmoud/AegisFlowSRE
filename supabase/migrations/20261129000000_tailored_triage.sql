-- Tailored triage questions (docs/tailored-triage-design.md)
--
-- * system_profiles: uploaded system profiles, kept as validated (with the
--   file's SHA-256) so every question-set version can be traced to its file
-- * triage_question_sets: versions of the Jev question wording and their
--   lifecycle draft -> approved -> active -> retired (or rejected).
--   At most one version is active. Version 0 is the built-in wording in the
--   code and is never stored.
-- * incident_analyses.question_set_version: which wording triaged each incident
--
-- Like the other tables, these are reachable only through the backend
-- (secret key); row-level security is on with no policies.

create table if not exists public.system_profiles (
    id           uuid primary key default gen_random_uuid(),
    sha256       text not null check (sha256 ~ '^[0-9a-f]{64}$'),
    filename     text,
    content      jsonb not null,
    uploaded_by  text not null,
    uploaded_at  timestamptz not null default now()
);

create index if not exists system_profiles_uploaded_at_idx on public.system_profiles (uploaded_at desc);

create table if not exists public.triage_question_sets (
    id                uuid primary key default gen_random_uuid(),
    version           int  not null unique check (version > 0),
    status            text not null default 'draft'
                      check (status in ('draft', 'approved', 'active', 'retired', 'rejected')),
    questions         jsonb not null,
    rationale         text,
    warnings          jsonb not null default '[]'::jsonb,
    profile_id        uuid references public.system_profiles (id),
    based_on_version  int,
    drafted_by_model  text,
    calibration       jsonb,
    created_by        text not null,
    created_at        timestamptz not null default now(),
    approved_by       text,
    approved_at       timestamptz,
    activated_by      text,
    activated_at      timestamptz,
    retired_at        timestamptz,
    rejected_by       text,
    rejected_at       timestamptz,
    review_note       text
);

-- At most one active version, even if two admins activate at the same moment.
create unique index if not exists triage_question_sets_one_active
    on public.triage_question_sets ((true)) where status = 'active';

alter table public.incident_analyses
    add column if not exists question_set_version int;

alter table public.system_profiles      enable row level security;
alter table public.triage_question_sets enable row level security;

revoke all on public.system_profiles, public.triage_question_sets from anon, authenticated;
