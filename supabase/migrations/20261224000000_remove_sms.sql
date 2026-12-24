-- =============================================================================
-- AegisFlow — text messages are gone: email, Slack and the dashboard page people
-- =============================================================================
-- Deletes the saved mobile numbers for good. They were only used for texts.
-- Restart the backend with the version without texts before applying this.
-- Safe to run more than once. Paste into Dashboard → SQL Editor → Run.
-- =============================================================================

alter table public.user_roles
  drop column if exists phone,
  drop column if exists sms_pages;

notify pgrst, 'reload schema';
