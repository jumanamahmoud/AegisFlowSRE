-- =============================================================================
-- System profiles can be archived (hidden from the list and from new drafts)
-- when a question version still refers to them, or deleted when nothing does.
-- Apply: Dashboard → SQL Editor → Run (or supabase db push).
-- =============================================================================

alter table public.system_profiles add column if not exists archived_at timestamptz;
alter table public.system_profiles add column if not exists archived_by text;
