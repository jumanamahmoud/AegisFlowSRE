-- =============================================================================
-- AegisFlow — Phase 13 (module 13): reports (FR-27)
-- =============================================================================
-- incidents.left_out_of_reports   a responder marked it as a test, or something
--                                 else that shouldn't count in the reports.
--                                 Who and when is on the incident's timeline.
--
-- The reports work without this; only leaving an incident out needs it.
-- Safe to run more than once. Paste into Dashboard → SQL Editor → Run.
-- =============================================================================

alter table public.incidents
  add column if not exists left_out_of_reports boolean not null default false;

-- Tell the API about the new column straight away.
notify pgrst, 'reload schema';
