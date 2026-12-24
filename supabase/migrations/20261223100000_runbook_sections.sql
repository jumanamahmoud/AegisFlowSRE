-- =============================================================================
-- AegisFlow — Phase 10 (module 10): a section for each part of a runbook
-- =============================================================================
-- triggers         exact alert names the runbook is for (the best match there is)
-- trigger_note     when to use it, in words: a threshold or a manual event
-- prerequisites    access and tools needed first (Markdown)
-- body             the steps, as before (Markdown)
-- rollback         how to undo the steps if they make it worse (Markdown)
-- escalation       who to call if it doesn't work, besides who is on call
-- last_tested_*    when someone last followed it and it worked
--
-- Runbooks written before this keep working; the new parts are simply empty.
-- Safe to run more than once. Paste into Dashboard → SQL Editor → Run.
-- =============================================================================

alter table public.runbooks
  add column if not exists triggers       text[] not null default '{}',
  add column if not exists trigger_note   text not null default '' check (char_length(trigger_note) <= 500),
  add column if not exists prerequisites  text not null default '' check (char_length(prerequisites) <= 5000),
  add column if not exists rollback       text not null default '' check (char_length(rollback) <= 10000),
  add column if not exists escalation     text not null default '' check (char_length(escalation) <= 1000),
  add column if not exists last_tested_at timestamptz,
  add column if not exists last_tested_by text;

-- An exact alert name is now enough to know when to suggest a runbook.
alter table public.runbooks drop constraint if exists runbooks_has_scope;
alter table public.runbooks add constraint runbooks_has_scope
  check (cardinality(service_ids) + cardinality(categories) + cardinality(triggers) > 0);

notify pgrst, 'reload schema';
