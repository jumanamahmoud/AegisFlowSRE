-- The Alerts & tickets page lists alerts by kind: tickets are source = 'manual'.
create index if not exists alerts_source_idx on public.alerts (source, received_at desc);
