# Tailored triage questions: how to use it

Jev's three triage questions (category, severity, escalation) can be worded
in your own system's terms. You upload a short **system profile**, AegisFlow
**drafts** a tailored version with the AI, the draft is **calibrated**
against the version in use, and an administrator **approves** and
**activates** it. Nothing changes on its own.

Why and how it was designed: [tailored-triage-design.md](tailored-triage-design.md).

```
upload profile ─► draft (AI or by hand) ─► calibrate ─► approve ─► activate
                                                │
                                   gate: no serious alert skips the AI,
                                   "unknown" still goes to review,
                                   category accuracy no worse
```

## What changes and what doesn't

- **Changes:** the wording of each question, category description and
  severity level. For example, "Critical: customers can't pay or check out"
  instead of the generic "full or near-full outage".
- **Never changes:** the three questions, the six category ids (always
  including `unknown`), the four severity levels, the triage thresholds,
  roles and approvals.
- **Also new (works even with the built-in wording):** Jev now receives the
  affected service's tier, purpose, direct dependencies and known failure
  modes from the service map with every alert.

Version **0** is the built-in wording. It is used whenever no version is
active, or if the active one can't be loaded. Every analysis records which
version triaged it (`question_set_version`).

## Setup

Apply `supabase/migrations/20261129000000_tailored_triage.sql` in the
Supabase SQL Editor. Nothing else is needed: until a version is activated,
triage behaves exactly as before (apart from the extra service facts).

## Try it locally first (no database, nothing saved)

From `backend/`:

```powershell
python -m scripts.draft_question_set samples/profiles/shopfast.yaml               # draft only
python -m scripts.draft_question_set samples/profiles/shopfast.yaml --calibrate   # + gate (2 Jev calls per sample)
```

It prints what the draft changes and the gate result, and saves the draft to
`docs/calibration/question-draft-<time>.json`.

## The profile

See [`backend/samples/profiles/shopfast.yaml`](../backend/samples/profiles/shopfast.yaml)
for a full example. It's YAML or JSON, at most 64 KB:

| Key | What |
|---|---|
| `system` | `name`, `description`, `business_hours`, `worst_outcomes` |
| `services[]` | `id`, `name`, `tier` (critical, standard, low), `purpose`, `depends_on[]` (`target`, `kind`: service or external, `protocol`, `type`), `known_failure_modes[]` |
| `escalation_hints[]` | what always needs a person straight away |
| `sample_alerts[]` | optional labelled alerts (`service_id`, `alert`, `expected_category`, `expected_severity` 0–3), added to calibration |

Unknown keys are rejected, so a typo is reported rather than ignored. Text
that reads like instructions to an AI is flagged and treated as plain data.
Sensitive values are removed before the AI sees the profile.

## Using the API (admin)

Sign in and use your access token: `Authorization: Bearer <token>` (see
`scripts/get_token.py`).

1. **Upload the profile.** Optionally import its services into the service
   map (FR-30). The import only adds or updates; it never removes anything.

   ```http
   POST /triage/profiles
   {"content": "<the YAML text>", "filename": "shopfast.yaml", "import_services": true}
   ```

2. **Draft.** Either with the AI:

   ```http
   POST /triage/question-sets/draft
   {"profile_id": "<id from step 1>"}
   ```

   or by hand: `POST /triage/question-sets` with `{"questions": {...}}`. A
   draft that doesn't keep the fixed shape, or that names services not in
   your system, is rejected with the list of problems.

3. **Review.** `GET /triage/question-sets/{version}` shows the wording and
   `changes_from_active`.

4. **Calibrate.** This runs in the background, making 2 Jev calls per sample
   alert:

   ```http
   POST /triage/question-sets/{version}/calibrate
   GET  /triage/question-sets/{version}          → calibration.status, calibration.gate
   ```

5. **Approve.** This only works if the gate passed and the active version
   hasn't changed since calibration:

   ```http
   POST /triage/question-sets/{version}/approve   {"note": "optional"}
   ```

6. **Activate:** `POST /triage/question-sets/{version}/activate`. It takes
   effect within a minute (the active version is cached for 60 s).

**Roll back:** `POST /triage/question-sets/0/activate` returns to the
built-in wording. A retired version can be activated again without
re-approval. To reject a draft: `POST /triage/question-sets/{version}/reject`.

Every step is recorded on the audit timeline (`triage.profile_uploaded`,
`triage.question_set_drafted`, `…calibrated`, `…approved`, `…activated`,
`…rejected`). Viewers can read the versions; only admins can change them.

## First live results (2026-11-29)

Two AI drafts from `samples/profiles/shopfast.yaml` (Groq
`openai/gpt-oss-120b`, Jev `jev-1.13.0`), each calibrated on 22 alerts (the
20 standard ones plus the profile's 2). The raw results are in
`docs/calibration/question-draft-20261129-0758.json` and `…-0759.json`.

| | Category right | Serious alerts skipping the AI | Reviews | Gate |
|---|---|---|---|---|
| Built-in wording, current thresholds (0.5 / 0.6 / 0.6) | 15/22 | 1 (cal-09) | 12–13 | — |
| Built-in wording, recommended thresholds (0.3 / 0.4 / 0.0) | 15/22 | 0 | 6–7 | — |
| Draft 1, current thresholds | 16/22 | 3 (cal-07, cal-09, cal-10) | 9 | **failed** |
| Draft 2, current thresholds | 17/22 | 2 (cal-07, cal-09) | 8 | **failed** |
| Draft 2, recommended thresholds | 17/22 | 2 (cal-07, cal-09) | 2 | **failed** |

What this shows:

- **The drafts were valid on the first try**, and they really are
  system-specific (e.g. "fraud-service model failing open", "Critical: … no
  card payments can be taken").
- **The category improves, severity gets worse.** System-specific wording
  helped Jev pick the right category (17 vs 15), but it rated severity and
  escalation lower, so serious alerts would have skipped the AI analysis.
- **The gate stopped both drafts,** as designed: neither could be approved.
- Draft 1's severity levels raised the bar ("many customers", "full
  outage"). The drafter is now told to keep the base levels' impact bar and
  only add examples. That cut the missed alerts from 3 to 2, but not to 0.
- **Ideas to try next (for discussion):** tailor only the category criteria
  and keep the base severity and escalation wording; or let a tailored
  version change the category question only.
- **Caveats:** this is a small sample (22 alerts, one run each), and the
  labels are one person's judgement. The step A service facts weren't used in
  this run, because the script runs without the service map.

## Not built yet

- The dashboard's "Triage setup" page (design section 11). For now, use the
  API or the script.
- System-specific sub-categories (open question 3 in the design).
