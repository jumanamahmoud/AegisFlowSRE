-- Phase 8: Slack and SMS (FR-22, FR-23).
--
-- * user_roles.phone          a mobile number in international form (+447700900123),
--                             set by the person on My account
-- * user_roles.sms_pages      whether that person wants a text for Critical pages
-- * user_roles.slack_user_id  their Slack member id, found by email ("U0123ABC")
-- * slack_messages            every Slack message AegisFlow posted about an
--                             incident, so it can be updated when the incident
--                             is picked up, moved to Review or closed
--
-- The backend uses the service-role key; nothing here is readable with the
-- anon or authenticated keys.

alter table public.user_roles
    add column if not exists phone         text,
    add column if not exists sms_pages     boolean not null default false,
    add column if not exists slack_user_id text;

create table if not exists public.slack_messages (
    id          uuid        primary key default gen_random_uuid(),
    incident_id uuid        not null references public.incidents (id) on delete cascade,
    -- 'channel': the shared incidents channel; 'dm': a direct message to user_id.
    kind        text        not null check (kind in ('channel', 'dm')),
    user_id     uuid,
    channel     text        not null,
    ts          text        not null,
    created_at  timestamptz not null default now(),
    unique (channel, ts)
);
create index if not exists slack_messages_incident_idx on public.slack_messages (incident_id);
-- One shared-channel message per incident.
create unique index if not exists slack_messages_one_channel_post
    on public.slack_messages (incident_id) where kind = 'channel';

alter table public.slack_messages enable row level security;
revoke all on public.slack_messages from anon, authenticated;
