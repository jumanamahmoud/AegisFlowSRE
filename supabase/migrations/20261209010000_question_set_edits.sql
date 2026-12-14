-- People can edit a draft question set by hand, before or after calibration.
-- edited_by/edited_at: the last hand edit. ai_questions: an AI draft's wording
-- as the AI wrote it, kept on the first hand edit so the page can show which
-- questions a person changed.
alter table public.triage_question_sets
    add column if not exists edited_by    text,
    add column if not exists edited_at    timestamptz,
    add column if not exists ai_questions jsonb;
 