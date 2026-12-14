-- AegisFlow: an invitation is accepted only when the person has chosen a
-- password on the dashboard's /welcome page (FR-55). Opening the link alone
-- (Supabase marks the email confirmed and signs them in) no longer counts:
-- a person who opened it but never set a password can be sent a new link,
-- or the invitation removed.
alter table public.user_roles
    add column if not exists accepted_at timestamptz;
