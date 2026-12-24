-- =============================================================================
-- AegisFlow — Phase 10 (module 10): checks, known failures and old versions
-- =============================================================================
-- runbooks.checks        up to 5 questions AegisFlow answers itself from a metric,
--                        the logs or the deploys of a service. Read-only.
-- runbooks.failures      which known failures of its services the runbook covers:
--                        [{"service_id": …, "failure": …}]
-- runbooks.version       goes up by one with every edit
-- runbook_versions       what a runbook said before each edit
-- runbook_check_runs     the answers on an incident, one row each time the checks
--                        ran. analysis_id is set when an AI analysis was given them.
--
-- Apply 20261223100000_runbook_sections.sql first.
-- Safe to run more than once. Paste into Dashboard → SQL Editor → Run.
-- =============================================================================

alter table public.runbooks
  add column if not exists checks   jsonb not null default '[]'::jsonb
    check (jsonb_typeof(checks) = 'array' and jsonb_array_length(checks) <= 5),
  add column if not exists failures jsonb not null default '[]'::jsonb
    check (jsonb_typeof(failures) = 'array' and jsonb_array_length(failures) <= 20),
  add column if not exists version  integer not null default 1;

create table if not exists public.runbook_versions (
  runbook_id  uuid not null references public.runbooks (id) on delete cascade,
  version     integer not null,
  content     jsonb not null,
  saved_at    timestamptz not null,
  saved_by    text not null,
  primary key (runbook_id, version)
);

create table if not exists public.runbook_check_runs (
  id           uuid primary key default gen_random_uuid(),
  incident_id  uuid not null references public.incidents (id) on delete cascade,
  analysis_id  uuid references public.incident_analyses (id) on delete set null,
  -- runbook id → {"version", "verdict", "results": [...]}
  runbooks     jsonb not null default '{}'::jsonb,
  checked_at   timestamptz not null default now(),
  -- Empty: AegisFlow, before an AI analysis.
  checked_by   text
);

create index if not exists runbook_check_runs_incident_idx
  on public.runbook_check_runs (incident_id, checked_at desc);

-- Only the backend (service role) reads and writes these.
alter table public.runbook_versions   enable row level security;
alter table public.runbook_check_runs enable row level security;
revoke all on public.runbook_versions, public.runbook_check_runs from anon, authenticated;

notify pgrst, 'reload schema';
