-- =============================================================================
-- AegisFlow — Phase 5: merge "acknowledged" into "mitigating" (FR-15)
-- =============================================================================
-- The lifecycle is now  open → mitigating → resolved → closed.
-- "acknowledged" and "mitigating" meant nearly the same thing, so picking an
-- incident up now moves it straight to mitigating, and that is when
-- acknowledged_at is recorded (time to acknowledge, FR-27).
--
-- 1. change_incident_status stamps acknowledged_at on the first move to
--    mitigating (as well as the legacy acknowledged).
-- 2. Incidents still in "acknowledged" are moved to "mitigating", each with
--    an incident.status_changed event so the timeline explains it.
--
-- The enum value 'acknowledged' stays (Postgres can't drop enum values), but
-- the backend no longer allows moving into it.
--
-- Safe to run more than once. Paste into Dashboard → SQL Editor → Run.
-- =============================================================================

create or replace function public.change_incident_status(
    p_incident_id uuid,
    p_from        public.incident_status,
    p_to          public.incident_status,
    p_actor       text,
    p_note        text default null
)
returns setof public.incidents
language plpgsql
set search_path = public
as $$
declare
    v_row public.incidents;
begin
    update public.incidents
       set status          = p_to,
           -- first-time timestamps: never overwritten on a later re-entry
           acknowledged_at = coalesce(acknowledged_at,
                                      case when p_to in ('mitigating', 'acknowledged') then now() end),
           resolved_at     = coalesce(resolved_at,     case when p_to = 'resolved' then now() end),
           closed_at       = coalesce(closed_at,       case when p_to = 'closed'   then now() end)
     where id = p_incident_id
       and status = p_from
    returning * into v_row;

    if not found then
        return;  -- status changed concurrently (or incident gone): caller gets 0 rows
    end if;

    insert into public.audit_events (incident_id, event_type, actor, payload)
    values (
        p_incident_id,
        'incident.status_changed',
        p_actor,
        jsonb_strip_nulls(jsonb_build_object('from', p_from, 'to', p_to, 'note', p_note))
    );

    return next v_row;
end;
$$;

revoke execute on function public.change_incident_status(uuid, public.incident_status, public.incident_status, text, text)
    from public, anon, authenticated;
grant execute on function public.change_incident_status(uuid, public.incident_status, public.incident_status, text, text)
    to service_role;

-- Move existing acknowledged incidents to mitigating, recording why.
with moved as (
    update public.incidents
       set status = 'mitigating',
           acknowledged_at = coalesce(acknowledged_at, now())
     where status = 'acknowledged'
    returning id
)
insert into public.audit_events (incident_id, event_type, actor, payload)
select id,
       'incident.status_changed',
       'system:migration',
       jsonb_build_object('from', 'acknowledged', 'to', 'mitigating',
                          'note', 'Acknowledged and mitigating were merged into one status')
  from moved;
