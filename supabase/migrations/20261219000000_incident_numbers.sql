-- UI rework: every incident gets a short running number, shown as INC-<n>
-- on the dashboard, in Slack, emails and texts. Existing incidents are
-- numbered in the order they were opened; new ones take the next number.

alter table public.incidents add column if not exists number bigint;

with ordered as (
  select id, row_number() over (order by created_at, id) as n
  from public.incidents
)
update public.incidents i
set number = o.n
from ordered o
where o.id = i.id and i.number is null;

create sequence if not exists public.incidents_number_seq owned by public.incidents.number;
select setval('public.incidents_number_seq', coalesce((select max(number) from public.incidents), 0) + 1, false);

alter table public.incidents alter column number set default nextval('public.incidents_number_seq');
alter table public.incidents alter column number set not null;
create unique index if not exists incidents_number_key on public.incidents (number);

-- Only the backend (service role) creates incidents.
grant usage, select on sequence public.incidents_number_seq to service_role;
