-- Earlier calibration runs of a version, newest first. A rerun or a hand edit
-- used to replace the last run, so a failed run vanished once a rerun passed.
-- Each entry keeps the run's verdict, reasons and scores (not every answer).
alter table public.triage_question_sets
    add column if not exists calibration_history jsonb not null default '[]'::jsonb;
