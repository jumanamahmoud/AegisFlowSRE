-- =============================================================================
-- AegisFlow — Phase 6: correcting triage (FR-44) and asking for the AI (FR-45)
-- =============================================================================
-- triage_corrected_at  when a person last set the category or severity by hand
-- triage_corrected_by  who did it (their email)
--     A later analysis keeps a person's correction: it is saved on the analysis
--     row as usual, but the incident's category and severity stay as corrected.
--     Every correction is a `triage.corrected` audit event with the old and new
--     values.
-- analysis_force_ai    the queued analysis was asked for by a person and runs
--     the AI even when the quick triage rates the alert low risk. Kept on the
--     row (not only in memory) so a restart still honours it; cleared when the
--     analysis finishes.
--
-- Safe to run more than once. Paste into Dashboard → SQL Editor → Run.
-- =============================================================================

alter table public.incidents
    add column if not exists triage_corrected_at timestamptz,
    add column if not exists triage_corrected_by text,
    add column if not exists analysis_force_ai   boolean not null default false;
