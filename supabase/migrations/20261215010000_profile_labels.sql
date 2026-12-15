-- A short label for each uploaded system profile, so uploads of the same
-- system can be told apart ("Added fraud-check service"), and which upload a
-- profile was copied from when it was uploaded again.
alter table public.system_profiles
  add column if not exists label text check (label is null or char_length(label) between 1 and 80),
  add column if not exists copied_from uuid references public.system_profiles (id) on delete set null;
