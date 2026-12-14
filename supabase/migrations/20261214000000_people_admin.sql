-- AegisFlow: administrators add people from the dashboard (FR-55).
--   * display_name            optional name shown instead of the email
--   * invited_at / invited_by when and by whom an invitation was last sent
--   * disabled_at / disabled_by  a switched-off account: it can't sign in
--     (Supabase ban) and the backend refuses its requests at once.
-- Accounts are still Supabase Auth users; this only adds to their role row.
alter table public.user_roles
    add column if not exists display_name text,
    add column if not exists invited_at   timestamptz,
    add column if not exists invited_by   text,
    add column if not exists disabled_at  timestamptz,
    add column if not exists disabled_by  text;

alter table public.user_roles
    drop constraint if exists user_roles_display_name_length;
alter table public.user_roles
    add constraint user_roles_display_name_length check (display_name is null or char_length(display_name) <= 80);
