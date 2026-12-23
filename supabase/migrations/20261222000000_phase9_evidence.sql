-- Phase 9 (module 9, FR-10): evidence for the AI analysis.
--
-- deployments: what was released, where and when. Sent by a deploy script or
-- CI with an API key (POST /deployments), or by a GitHub webhook
-- (POST /deployments/github). The same deploy sent twice is stored once.
--
-- incident_evidence: what was gathered for an incident: recent deploys,
-- metrics and log lines, each tagged E1, E2… so the AI analysis can cite them.
-- One row per gathering: with the analysis (analysis_id set) or when a
-- responder gathers again (gathered_by set). Kept apart from
-- incident_analyses so a missing or failed evidence save never loses an
-- analysis.

create table if not exists public.deployments (
  id           uuid primary key default gen_random_uuid(),
  service_id   text not null,
  version      text,
  commit_sha   text,
  description  text,
  deployed_by  text,
  environment  text,
  url          text,
  deployed_at  timestamptz not null default now(),
  source       text not null default 'api' check (source in ('api', 'github')),
  -- The sender's own id for the deploy, so a repeat is recognised.
  external_id  text,
  api_key_id   uuid,
  received_at  timestamptz not null default now()
);

create index if not exists deployments_service_time_idx on public.deployments (service_id, deployed_at desc);
create unique index if not exists deployments_external_key on public.deployments (source, external_id)
  where external_id is not null;

create table if not exists public.incident_evidence (
  id           uuid primary key default gen_random_uuid(),
  incident_id  uuid not null references public.incidents (id) on delete cascade,
  analysis_id  uuid references public.incident_analyses (id) on delete set null,
  gathered_at  timestamptz not null default now(),
  gathered_by  text,
  -- 'full' (deploys, metrics, logs: when the AI runs or a person asks) or
  -- 'deploys' (routine incidents the AI skips).
  scope        text not null default 'full' check (scope in ('full', 'deploys')),
  window_start timestamptz,
  window_end   timestamptz,
  items        jsonb not null default '[]'::jsonb,
  sources      jsonb not null default '[]'::jsonb
);

create index if not exists incident_evidence_incident_idx on public.incident_evidence (incident_id, gathered_at desc);

-- Only the backend (service role) reads and writes these.
alter table public.deployments       enable row level security;
alter table public.incident_evidence enable row level security;
revoke all on public.deployments, public.incident_evidence from anon, authenticated;
