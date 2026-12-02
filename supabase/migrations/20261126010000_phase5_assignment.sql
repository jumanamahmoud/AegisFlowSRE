-- =============================================================================
-- AegisFlow — Phase 5: who is working on an incident (FR-16) + list filters
-- =============================================================================
-- assigned_to        the responder working on the incident (auth.users id)
-- assigned_to_email  their email, kept so the list needs no Auth lookup
-- assigned_at        when they were assigned
--
-- Moving an incident to "mitigating" assigns it to that person if nobody is
-- assigned yet; responders can also assign or reassign it. Every change is an
-- `incident.assigned` audit event.
--
-- Safe to run more than once. Paste into Dashboard → SQL Editor → Run.
-- =============================================================================

alter table public.incidents
    add column if not exists assigned_to       uuid references auth.users (id) on delete set null,
    add column if not exists assigned_to_email text,
    add column if not exists assigned_at       timestamptz;

create index if not exists incidents_assigned_to_idx on public.incidents (assigned_to);

-- Filters on the incident list (FR-31): by severity and by when it was opened.
create index if not exists incidents_severity_created_idx on public.incidents (severity, created_at desc);
create index if not exists incidents_created_at_idx on public.incidents (created_at desc);
