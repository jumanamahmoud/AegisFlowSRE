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
python -m scripts.draft_question_set samples/profiles/shopfast.yaml --notes samples/profiles/shopfast-notes.md --calibrate   # + Markdown notes
```

**Do the notes help?** `--compare-notes` drafts from the same profile once
without and once with the notes, then calibrates both drafts and the
built-in questions on the same alerts (3 Jev calls per sample). The AI and
Jev don't answer the same way every time, so use `--repeat N` to average
over several runs. It prints a summary and saves everything to
`docs/calibration/notes-comparison-<time>.json`:

```powershell
python -m scripts.draft_question_set samples/profiles/shopfast.yaml --notes samples/profiles/shopfast-notes.md --compare-notes --repeat 3
```

It prints what the draft changes and the gate result, and saves the draft to
`docs/calibration/question-draft-<time>.json` before calibrating. If Jev
times out on some alerts, they are tried again; any that still fail are left
out and the gate fails. Calibrate the saved draft again later without
drafting a new one:

```powershell
python -m scripts.draft_question_set samples/profiles/shopfast.yaml --calibrate --from-draft ..\docs\calibration\question-draft-<time>.json
```

If Jev is often slow, raise `JEV_TIMEOUT_S` in `backend/.env` (seconds per
call, default 10).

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

### Optional Markdown notes

The YAML/JSON profile is **required**. Alongside it you can add one
**Markdown notes file** (`.md`) with what the profile has no fields for: how
the pieces fit together, how your team judges impact, past incidents and what
they taught you. See [`backend/samples/profiles/shopfast-notes.md`](../backend/samples/profiles/shopfast-notes.md).

- The AI gets the profile first, then the notes as written (up to 40,000
  characters, 64 KB). Both are redacted and go inside the same untrusted-data
  block. Instruction-like text in the notes is flagged.
- The notes are stored with the profile, and their file name and SHA-256 are
  on the audit timeline.
- Service names written in the notes (like `orders-db`) count as part of
  your system, so a draft may mention them. Nothing in the notes is imported
  into the service map.
- A Markdown file on its own isn't accepted as a profile, and a profile
  can't contain `notes:`.
- Don't paste your calibration alerts into the notes: the gate would then
  measure how well the AI copied them, not how well it understood the
  system.

## Using the API (admin)

Sign in and use your access token: `Authorization: Bearer <token>` (see
`scripts/get_token.py`).

1. **Upload the profile.** Optionally import its services into the service
   map (FR-30). The import **replaces** the service map: services and
   links that aren't in the profile are retired, and facts it leaves out are
   cleared. Nothing is deleted from Neo4j, so the map as it was during a past
   incident can still be read back.

   ```http
   POST /triage/profiles
   {"content": "<the YAML text>", "filename": "shopfast.yaml",
    "notes": "<the Markdown text, optional>", "notes_filename": "shopfast-notes.md",
    "import_services": true}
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

## Follow-up experiments (2026-11-30 and 2026-12-01)

| Run | Category right | Serious alerts skipping the AI | "Unknown" not reviewed | Gate |
|---|---|---|---|---|
| Built-in wording (the reference in each run) | 15/22 | 1–2 | 0 | — |
| AI draft from YAML, 3rd try | 12/22 | 2 (cal-09, cal-10) | 0 | failed |
| **Category wording only** (from draft 2), built-in severity and escalation | **17/22** | 1 (cal-09, as built-in) | 0 | failed (cal-09) |
| AI draft from a Markdown-only profile (same facts as the YAML; an early version of the notes feature) | 17/22 | 2 (cal-07, cal-09) | 1 (cal-19) | failed |

- **The cause is the escalation and severity wording.** Every full draft adds
  payment examples to the escalation question ("anything that stops card
  payments…"), and Jev then treats them as the only reasons to escalate.
  Escalation for cal-09 (orders-db replica lag) fell from about 0.47 to
  about 0.2, and for cal-10 (email backlog) from about 0.45 to about 0.2.
- **Category-only tailoring kept escalation unchanged** (cal-09: 0.47
  vs 0.46) and still improved categories. Its only miss is cal-09, which the
  built-in wording also misses (escalation just under 0.5). With
  `AEGIS_ESCALATION_THRESHOLD=0.4` that run passes the gate. This threshold
  was chosen on the same 22 alerts, so check it on more.
- **The Markdown-only profile gave as good a category score as the best YAML
  draft**, but the same escalation problem. It also made Jev confident enough
  to file a vague alert (cal-19) as security, so that alert skipped review.
  It held the same facts as the YAML, so it said nothing about whether
  *extra* notes help. That is what `--compare-notes` measures.

## Do Markdown notes help? (2026-12-01)

`--compare-notes --repeat 3` with `shopfast.yaml` and `shopfast-notes.md`,
22 alerts, current thresholds (0.5 / 0.6 / 0.6). Raw results:
`docs/calibration/notes-comparison-20261201-1017.json`.

| Average of 3 runs | Category right | Severity exact | Serious alerts skipping AI | "Unknown" not reviewed | Reviews | Gate passed |
|---|---|---|---|---|---|---|
| Built-in wording | 15.0/22 | 13.0/22 | 1.0 | 0 | 12.3 | — |
| Draft without notes | 13.3/22 | 11.7/22 | 2.0 | 0.7 | 10.0 | 0 of 3 |
| Draft with notes | **15.3/22** | **13.7/22** | **1.0** | **0** | 10.0 | **1 of 3** |

- **With notes, every measure was better than without,** and run 3 was the
  first AI draft to pass the gate (16/22 categories, no serious alert
  skipping the AI, 8 reviews instead of 13).
- **Why it passed:** that draft left the escalation question as built in, and
  its High level reads "…payment failures, order backlog, or old order
  status". "Old order status" comes from the notes (the orders-db replica),
  and it lifted cal-09 from Moderate to High.
- **Caveats:**
  - The notes were written by someone who had seen the calibration alerts.
    They copy none of them, but "replica lag shows customers an old order
    status" is close to cal-09. A fair test needs notes written without
    seeing the alerts, or new alerts that the notes' author hasn't seen.
  - Groq hit its rate limit and switched to the smaller `gpt-oss-20b` model
    for 3 of the 6 drafts, so the two sides didn't always use the same model.
  - 3 runs is a small sample. One draft with notes still let 2 serious
    alerts skip the AI, because it narrowed the escalation question again.

## Controlled experiment: threshold first, then A vs B, n = 10 (2026-12-01)

The earlier results came from 1–3 runs each, with the drafting model
sometimes switching on rate limits. This experiment fixes that and decides
between the two tailoring designs with rules agreed beforehand.

**Tools used** (all reusable, from `backend/`):

- **Jev score cache** (`engine/score_cache.py`): answers are keyed by
  (wording version = hash of the exact wording, alert id), plus a hash of the
  alert text, service, facts and Jev model. Re-runs, `--resume` and re-scoring
  only pay for wording that is new. Stored in
  `docs/calibration/score-cache/jev-scores.jsonl` (462 entries after this
  experiment).
- `python -m scripts.escalation_threshold` scores the threshold from the saved
  runs, with no Jev calls. Output: `docs/calibration/escalation-threshold.md`.
- `python -m scripts.compare_configs PROFILE --notes NOTES --runs 10` runs
  the A vs B experiment. `--report FILE` re-scores a saved run without any
  calls. Output: `docs/calibration/ab-20261201-1210.json` and `.md`.
- **Configuration B** (category-only drafting) is also available in the API:
  `POST /triage/question-sets/draft {"profile_id": …, "scope": "category"}`.

### Step 1: the escalation threshold on its own

Built-in (v0) escalation scores across 13 saved runs of the 22 alerts
(details in `escalation-threshold.md`):

- **Three serious alerts are caught only by escalation** (Jev rates them
  below High): cal-07 (0.35–0.38), cal-09 (0.45–0.49) and cal-04 (0.91).
  cal-10 is borderline at 0.43–0.48, but Jev rates it High.
- **Every non-serious alert outside review scores at most 0.13** (cal-12).
  The ones that score higher, cal-13 (0.42–0.47), cal-20 and profile-02,
  already go to review on low confidence or `unknown`, so they run the AI
  whatever the threshold.
- **So there is a clean gap between 0.13 and 0.35.** The calibrated
  threshold is its middle: **0.24**.

| Escalation ≥ | Built-in runs missing a serious alert | AI runs per 22 alerts (mean) |
|---|---|---|
| 0.50 (current) | **13 of 13** (cal-09 always; cal-07 in 2) | 17.2 |
| 0.40–0.45 | 2 of 13 (cal-07) | 18.2 |
| **0.24** (calibrated) to 0.35 | **0 of 13** | 18.3 |

**The built-in baseline was under-calibrated:** at 0.5 it lets cal-09
(orders-db replica lag) skip the AI in every run. Lowering the threshold costs
about one more AI run per 22 alerts. Some drafts that reword the escalation
question still miss a serious alert, because their cal-09 and cal-10
escalation falls to 0.15–0.22. That is inside the 0.13–0.35 gap but below
0.24; a lower threshold would catch some of them (not tested).

All of these runs were made **without service facts**, unlike the live
pipeline; see the next section for what facts change. Counts checked again on
2026-12-02: 13 distinct built-in runs in `docs/calibration/`, 14 with one
scratch file that isn't in the repository. At 0.24 all 14 miss nothing.
Of the 39 saved drafts (one from the scratch file), 11 pass the gate at 0.24
and 2 at 0.5.

### Step 2: A vs B, 10 runs each

- **A:** full draft with notes.
- **B:** category only, from the same profile and notes; severity and
  escalation keep the built-in wording.

Both got the same 22 alerts and the same input, and the drafting model was
pinned to `gpt-oss-120b` for all 20 drafts. The run order alternated between
A and B. The built-in wording was scored once, from the cache.

At the calibrated threshold (0.24):

| | Category right, mean (min–max) | Missed serious, mean (min–max) | "Unknown" not reviewed, mean | Reviews, mean (rate) | Gate passed |
|---|---|---|---|---|---|
| Built-in | 15/22 | 0 | 0 | 13 (59%) | — |
| A: full draft with notes | 14.7 (13–17) | 0.2 (0–1) | 0.2 | 10.8 (49%) | 1/10 |
| B: category only | 14.7 (13–16) | **0.0 (0–0)** | 0.5 | 11.9 (54%) | **5/10** |

At the current threshold (0.5), both configurations are disqualified by
rule 1 (worst run: 2 missed), and the built-in wording itself misses cal-09.

**Decision rules, in order:**

1. **Safety:** A's worst run missed 1 (cal-09, in runs 8 and 9) and B's
   missed 0. Both pass.
2. **Compare:** B misses fewer serious alerts (0.0 vs 0.2). A sends fewer
   alerts to review (10.8 vs 11.9).
3. **Within noise:** both differences are within 2 standard errors, so
   **B is preferred** as the simpler, more constrained design.
4. **Does it beat the built-in?** **No.** B passed the gate in only 5 of 10
   runs (rule: at least 8), and neither configuration improved category
   accuracy (14.7 vs 15). B's failures were:
   - the vague alert cal-19 ("something looks off with the numbers" on
     fraud-service) confidently filed as security, so it skipped review
     (4 runs; cal-20 once)
   - a category score 1–2 below the built-in (3 runs)

**Recommendation:**

- **Keep the built-in question wording.**
- **Lower `AEGIS_ESCALATION_THRESHOLD` from 0.5 into the 0.14–0.35 gap
  (0.24).** Nearly all the safety gain comes from this.
- If tailoring is pursued further, use **Configuration B only**, with two
  changes first:
  - keep vague alerts in `unknown`, for example by not letting the category
    criteria mention fraud-service under security
  - prove a category gain that the built-in wording doesn't already reach
- Keep the gate as it is: it correctly blocked every draft that would have
  been unsafe or worse.

**What this changes from the earlier results:**

- The "17/22 categories" result came from 1–3 runs with a mixed drafting
  model. Over 10 pinned runs, tailored categories average 14.7/22, against
  15/22 for the built-in wording.
- **It doesn't test whether notes help:** A and B both used the notes, so
  there was no arm without them. In the two saved notes comparisons, 4 of 6
  drafts with notes pass at 0.24 and 0 of 6 without, but the drafting model
  was mixed.
- Two earlier drafts passed at 0.5, both with notes (file 1017 run 3 and file
  1036 run 1). Most drafts didn't.

**Limits:**

- **In-sample:** 22 alerts, and the threshold was chosen on the same alerts.
  Check 0.24 on new labelled alerts before relying on it.
- **One built-in sample:** the built-in score is one cached Jev answer,
  though its category result was 15/22 in every earlier run too.
- **Labels are one person's judgement.**
- **The notes were written after seeing the alerts.** That favours the
  tailored drafts, and they still didn't win.

## Category-only batch, with and without service facts, n = 5 (2026-12-02)

The same Configuration B (notes included), 22 alerts and pinned
`gpt-oss-120b`, at escalation threshold 0.24. Each draft is scored twice:
without service facts, and with the step A facts (tier, purpose, known failure
modes, dependencies) that the live pipeline gives Jev. The facts come from the
profile and are identical to the live service map for all 6 services. Earlier
experiments had no facts.

`python -m scripts.category_batch PROFILE --notes NOTES --runs 5`; data in
`docs/calibration/category-batch-20261202-1013.json`. The cache answered 22
Jev requests; 242 were new. All 5 drafts differ, and all pass the schema,
invented-service, instruction-safety and severity/escalation-lock checks.

| | Category right, mean (min–max) | Missed serious, mean (worst) | "Unknown" not reviewed | Reviews, mean (rate) | AI runs | Gate passed |
|---|---|---|---|---|---|---|
| Built-in, no facts | 15/22 | 0 | 0 | 13 (59%) | 19 | — |
| B, no facts | 14.6 (14–15) | 0 (0) | 1 in 5 runs (cal-19) | 12.6 (57%) | 19.2 | 2/5 |
| Built-in, facts | 17/22 | 0 | 0 | 10 (45%) | 20 | — |
| B, facts | 16.6 (16–17) | 0 (0) | 0 | 9.6 (44%) | 19.8 | 3/5 |

Facts change the gate's bar too: the built-in wording gets 17 with them, so
the drafts in the facts rows are held to 17, not 15.

**Facts against no facts, same draft:** category +1 to +3 in every run (mean
+2.0), reviews −3 to −5 in four runs and +1 in one (mean −3.0), missed serious
unchanged at 0, AI runs +0.6. The built-in wording moves the same way
(+2 category, −3 reviews, +1 AI run), so this comes from the facts, not the
tailored wording.

**What else the facts change:**

- **Severity (built-in):** exact 13 → 15 of 22, within one level 21 → 20. cal-07 and
  cal-09 rise from Moderate to High, so they no longer depend on the
  escalation score.
- **They also inflate some low alerts:** cal-15 (a certificate that expires in
  21 days) goes from Moderate to Critical, cal-19 and cal-20 to High. cal-11
  gets an unreviewed AI run at 0.24, in the built-in and in all 5 drafts.
- **The threshold matters less:** with facts nothing is missed at 0.5 either,
  by the built-in or any draft, and the built-in does 18 AI runs instead of
  20. Without facts, 0.5 misses cal-09 (built-in) and 1–2 alerts in every
  draft. So 0.24 mainly protects alerts whose service isn't in the map, or
  when the map can't be read.
- **The clean gap is gone with facts:** cal-11 (Moderate, escalation 0.28, not
  reviewed) and profile-02 (0.24) now sit at or above the threshold.

**Vague alerts:**

- **cal-19 without facts:** `security` in 3 of 5 drafts (confidence 0.59,
  0.40, 0.71), `unknown` in 2. Only run 4 skips review: 0.71 is above the 0.6
  bar, its severity confidence is 0.62, and its escalation of 0.22 is below
  0.24, so it skips the AI as well.
- **cal-19 with facts:** always reviewed; `unknown` in 4 drafts and `security`
  at 0.58 in run 4. Severity confidence is 0.42–0.44, so it goes to review
  whatever the category. That rests on one alert, and on facts for that
  service.
- All 5 drafts list "fraud-service model failing open" as a security example,
  including the 2 that kept cal-19 in `unknown`, so the example alone doesn't
  decide it.
- **cal-20:** `unknown` and reviewed in every run, with and without facts.

**Category misses that skip review** (wrong category, no human check): cal-08
(redis evictions, labelled infrastructure) in 4 of 5 drafts per arm, as
`database` or `dependency` at 0.98–1.00. The built-in is unsure there without
facts (0.39, reviewed) but files it as `dependency` at 0.80 with facts and
doesn't review it. cal-11 goes to `dependency` unreviewed in every facts run,
built-in included. Drafts do beat the built-in on profile-01 (security,
Critical; the built-in says `application`): 4 of 5 drafts get it right without
facts and 5 of 5 with.

**Recommendation: keep the built-in wording as the default.** The facts
explain the improvement; on top of them, category-only drafts average 16.6
against 17 with 0.4 fewer reviews. Drafts stay optional, behind the gate.

**Limits:**

- The 17/22 built-in score with facts was measured once. A 16 would let the
  two facts failures (both category 16) pass. Repeating it costs 22 Jev calls.
- 5 drafts and 22 alerts are few. 0.24 was chosen on these alerts, without
  facts.
- Some alerts are close to the profile's own failure modes ("TLS certificate
  expiry", "email provider rejecting messages") or are its sample alerts, so
  the facts probably look better here than on new alerts.
- `AEGIS_ESCALATION_THRESHOLD` wasn't in `backend/.env` when this ran; 0.24
  was set for these commands only.

## Test alerts that match the profile (2026-12-03)

**The problem.** The standard calibration alerts
(`backend/samples/calibration/alerts.json`) were written for the example
ShopFast profile (`api-gateway`, `checkout-service`, `order-service`,
`notification-service` ...). Scored against another profile they skew the
result: alerts on services the profile doesn't have get no service facts, the
tailored category wording can't apply to them, and the alert count changes
with every profile. With the 3 December profile, 11 of the 20 standard alerts
were on services it doesn't have.

**What a calibration now tests on** (`backend/engine/profile_alerts.py`).
A version tied to a profile is calibrated on one set of alerts for that
profile, from four sources:

| Source | What | Labels |
|---|---|---|
| standard | the standard alerts whose service is in the profile and that name nothing outside it (or outside what the service is connected to) | as written |
| derived | made from the profile's services: one per known failure mode, one per dependency the failure modes don't already cover, a full outage of each critical service, one quiet "all is fine" alert per tier and one vague alert | fixed rules, each with its reason (`label_basis`); no AI |
| profile | the profile's `sample_alerts` | the profile author's |
| override | a person's corrections: leave an alert out, relabel it or add one | the person's |

Every alert is checked. An unknown service, a system the profile doesn't
have, a system the service isn't connected to, or an invalid label leaves the
alert out (and says why). A doubtful label, such as a low-tier service
labelled Critical, is kept with a warning. Labels are a person's call.

**Fair comparison.** Both versions (the draft and the reference) answer the
same alerts with the same service facts, taken from the profile itself rather
than the live service map, under the same triage rule.

**Threshold.** `AEGIS_ESCALATION_THRESHOLD` now defaults to **0.24** (it was
0.5), so live triage and calibration use the calibrated threshold even when
`backend/.env` doesn't set it. The variable still overrides it.

**Where to see it.**

- `GET /triage/profiles/{id}/test-alerts`: the alerts a calibration would use,
  what was left out and why, and the facts per service.
- `POST /triage/question-sets/{version}/calibrate` takes an optional
  `{"alert_overrides": [...]}`; the run records its steps, progress, the
  alerts, and an explanation of every alert behind a gate failure.
- `python -m scripts.category_batch PROFILE --notes NOTES --alerts profile`
  runs the category-only batch on profile-matched alerts.

### Results: category-only batch on profile-matched alerts, n = 5 (2026-12-03)

The 3 December profile (`samples/profiles/shopfast-20261203.yaml`, 6
services, 9 sample alerts) with its 6,080-character notes, Configuration B,
pinned `gpt-oss-120b`, threshold 0.24, scored without and with service facts.
46 alerts: 9 standard, 28 derived, 9 profile samples; 11 standard alerts left
out (their services aren't in the profile). All 5 drafts pass every check
(one needed a second attempt). 543 new Jev calls. Data:
`docs/calibration/category-batch-20261203-2057.json`.

| | Category right, mean (min–max) | Missed serious | "Unknown" not reviewed | Reviews, mean | AI runs, mean | Gate passed |
|---|---|---|---|---|---|---|
| Built-in, no facts | 41/46 | 0 | 0 | 18 | 38 | — |
| B, no facts | 34.8 (33–38) | 0 | 0 | 21.0 | 40.0 | 0/5 |
| Built-in, facts | 37/46 | 0 | 0 | 16 | 37 | — |
| B, facts | 34.8 (34–37) | 0 | 0 | 21.0 | 38.0 | 1/5 |

By source (category right; drafts are the mean of 5):

| Alerts | No facts: built-in / drafts | Facts: built-in / drafts |
|---|---|---|
| standard (9) | 7 / 6.8 | 6 / 6.6 |
| derived (28) | 26 / 21.6 | 24 / 22.0 |
| profile samples (9) | 8 / 6.4 | 7 / 6.2 |

**What it shows:**

- **Safe either way:** no draft and no built-in run misses a serious alert or
  leaves an unknown alert unreviewed.
- **The drafts lose categories mainly to `unknown`.** The quiet "CPU at 55%,
  all normal" alerts and profile-08 go to `unknown` in all 5 drafts, and
  several application alerts (queue backlog, card authorisations timing out)
  in 3–5. The notes tell the AI to "route ambiguous or partial telemetry alerts
  ... to human review", and the drafts widen `unknown` to match. That costs
  about 3 extra reviews per 46 alerts.
- **On these alerts the facts lower the built-in's score (41 → 37),** unlike
  on the standard alerts (15 → 17). With facts, alerts whose text matches a
  known failure mode or names a dependency are more often filed as
  `dependency` (gen-payment-service-01, gen-notification-worker-01,
  profile-01, profile-07: application → dependency).
- **The derived labels are a judgement too.** Labelling a healthy CPU alert
  `infrastructure` follows the standard set (cal-16), but the built-in wording
  also files two of the three as `unknown`. Check derived labels before
  relying on a gate result; override any you disagree with.

**Recommendation (unchanged): keep the built-in wording.** On alerts matched to
the profile it beats every category-only draft without facts and all but one
with facts. If tailoring continues, keep the notes' "route ambiguous alerts to
review" guidance out of the category criteria, so drafts stop widening
`unknown`.

### Label and facts fixes, then the batch again, n = 5 (2026-12-04)

An audit of the 3 Dec misses found most of them came from the test set, not the
wording. Changed in `engine/profile_alerts.py` and `engine/service_facts.py`:

* **Quiet alerts** ("CPU at 55%, all normal") had no fault, so `unknown` was a
  fair answer. They now describe a minor host fault with no impact
  (infrastructure, Low).
* **Failure modes whose wording doesn't show the category** ("card
  authorisations timing out", "outbound email queue backlog") are left out
  instead of falling back to `application`; a person can label them with an
  override. A failure mode that repeats one of the profile's own sample alerts
  is left out so it isn't counted twice.
* **Standard alerts about an external system** follow the profile: `cal-08`
  (`redis-cache` evictions) is filed under `auth-service`, which uses it, and
  labelled `dependency`, since the profile lists `redis-cache` as an external
  cache. The change is listed on the alert.
* **New label warnings** (alert kept, shown in the dashboard): a category the
  text gives no reason for, a normal reading with no fault, and a label that
  contradicts how the profile describes the system the alert is about. On the
  3 Dec profile they flag `cal-01`, `profile-01`, `profile-07` and `profile-08`.
* **Facts:** dependencies are sent by the id alerts use, with what they are
  (`payment-db (external database)`, `fraud-service (internal service)`),
  instead of display names with no type. The service map now returns each
  dependency's id and kind, so live triage gets the same facts.

Batch: `docs/calibration/category-batch-20261204-1042.json`, 3 Dec profile and
notes, 5 new drafts, 43 alerts (9 standard, 25 derived, 9 profile), 477 Jev calls.

| | Built-in | Drafts (mean, range) | Gap | Gate passed |
|---|---|---|---|---|
| Before, no facts (46 alerts) | 41 (89%) | 34.8 (33–38) | −6.2 | 0/5 |
| Before, facts | 37 (80%) | 34.8 (34–37) | −2.2 | 1/5 |
| **After, no facts (43 alerts)** | **41 (95%)** | **40.2 (39–42)** | **−0.8** | **2/5** |
| After, facts | 39 (91%) | 36.6 (34–38) | −2.4 | 0/5 |

* **The label fixes closed most of the gap.** Without facts the drafts are now
  within one alert of the built-in, and two of five pass the gate (one beats
  it, 42 vs 41). New drafts were made for this run, and three of the five kept
  the built-in's `unknown` wording, so part of the gain may be draft
  variation.
* **The facts change made no difference.** On the 39 alerts that didn't change,
  the built-in with facts gets 35 right both before and after. Facts still
  cost accuracy, the same way as before: listing a service's dependencies
  makes Jev blame one of them for alerts that name no cause (`cal-01` full
  503 outage, `cal-13` late scoring job, `profile-07` email queue).
* **What's left is mostly the profile's own labels.** `profile-07`,
  `profile-08` and `profile-01` are the alerts the new warnings flag. Scored
  from the same answers with `profile-01` as `dependency` and the other two
  left out, the no-facts gap is −1.2 on 41 alerts.

### Drafter conventions, gate notes and held-out failure modes, n = 5 (2026-12-06)

Changed:

* **Drafter** (`engine/question_drafter.py`): the prompt states how alerts are
  labelled (the kind of fault, whatever its impact; host faults are
  infrastructure; only alerts with no fault, cause or system are `unknown`;
  sending unclear alerts to a person is the triage rule's job). The base
  `unknown` criterion is copied word for word into every draft, in code.
* **Gate notes** (`engine/calibration.py`, shown under the verdict as "Before
  you trust this result"): identical wording, a difference within run-to-run
  variation (±2 alerts), severity and review/AI-run changes, and wrong answers
  split into cautious (`unknown`, a person reviews them) and confident. The
  gate's rules and verdict are unchanged.
* **Held-out failure modes** (`--hold-out-modes`, experiments only): an alert
  made from a known failure mode is scored without that mode in its facts.
  The dashboard still sends every mode, like live triage.

Batch: `docs/calibration/category-batch-20261206-0900.json`, same profile,
notes and 43 alerts as 4 Dec.

| | Built-in | Drafts (mean, range) | Gap | Gate passed |
|---|---|---|---|---|
| 4 Dec, no facts | 41 | 40.2 (39–42) | −0.8 | 2/5 |
| **6 Dec, no facts** | **41** | **40.4 (37–43)** | **−0.6** | **3/5** |
| 4 Dec, facts | 39 | 36.6 (34–38) | −2.4 | 0/5 |
| **6 Dec, facts, modes held out** | **35** | **37.2 (36–39)** | **+2.2** | **5/5** |

* **Drafter rules: no clear change.** Without facts the mean moved 40.2 →
  40.4, within the noise. One draft got all 43 right; one failed the gate
  because an `unknown` alert (`cal-20`) would not have gone to review, which
  the gate caught.
* **The 4 Dec facts result was inflated by text matching.** With each alert's
  own failure mode held out, the built-in with facts drops from 39 to 35: four
  alerts it got right only because the facts repeated them now go to
  dependency, database or security. The drafts lose less, so with facts every
  draft passes the gate.
* **Facts still don't help overall.** Without facts the built-in (41) and the
  drafts (40.4) both do better than with them.
* **What's left is label judgement:** `cal-01` (full 503 outage, no cause),
  `profile-07`, `profile-01` and `profile-08` (the profile's own labels), and
  two derived alerts with a debatable label: `gen-auth-service-01` (token
  latency during login surges, read as security) and `gen-inventory-service-02`
  (reservation cleanup lag, read as database).

## Disputed labels settled, the 6 Dec batch rescored (2026-12-06)

The labels were settled in
`backend/samples/profiles/shopfast-20261203-overrides.json` (pass it with
`--overrides`). It is ShopFast-only, so the standard `cal-01` stays as it is
for other profiles. Rescored from the saved answers, with no new Jev calls:

| Alert | Was | Now | Why |
|---|---|---|---|
| `profile-01` card authorisations timing out | application | dependency | authorisation goes through the acquiring bank; nothing points at the service's own code |
| `profile-07` email queue backlog | application | left out | a slow worker and a rate-limiting provider both fit; the text doesn't say |
| `profile-08` node memory at 72%, nothing dropped | infrastructure | left out | a normal reading, not a fault. Labelling it `unknown` was tried first, but the gate then expects it to go to a person, which a severity-0 alert never does |
| `cal-01` 100% HTTP 503, no cause | application | unknown | no cause given; `unknown` sends this critical alert to a person |
| `gen-auth-service-01`, `gen-inventory-service-02` | application | unchanged | the labels are right. With their own failure mode held out, the only mode left in the facts (brute force; lock contention on `inventory-db`) pulls Jev to security or database, which is a real effect of facts, not a label error |

| Arm (41 alerts) | Built-in | Drafts, mean (range) | Gap | Gate passes |
|---|---|---|---|---|
| No facts | 41 | 39.6 (39–40) | −1.4 | 0/5 |
| Facts, modes held out | 35 | 37.8 (36–39) | +2.8 | 5/5 |

* **Without facts the built-in is now perfect (41/41)**, so there's nothing
  left for the drafts to gain. Every draft is 1–2 behind, within run-to-run
  variation. They all fail the gate only because it asks for at least the
  built-in's score, and the built-in hit the maximum.
* **With facts the drafts' lead grew from +2.2 to +2.8.** That's just over
  the noise margin of 2, but the margin itself comes from one pair of runs.
  The built-in's real spread still needs measuring before this counts as a
  gain.
* **All six of the built-in's misses with facts are right without them**
  (`cal-01`, `cal-13`, `gen-fraud-service-01`, `gen-checkout-api-02`,
  `gen-inventory-service-02`, `gen-auth-service-01`). Each time the facts
  pull the alert toward dependency, database or security. Labels aren't the
  problem anymore: the main thing left to fix is how the facts are used.

## How much the built-in varies between runs (2026-12-06)

`scripts/builtin_repeats.py` ran the built-in wording 4 more times on the same
41 alerts, using the settled labels and with failure modes held out. It skips
the score cache, which would otherwise replay one saved answer per alert. The
6 Dec batch's built-in answers count as a fifth run. That took 328 Jev calls;
one timed out and was retried. Data:
`docs/calibration/builtin-repeats-20261206-1300.json`.

| Arm | Correct in each run | Widest gap | Alerts answered differently by two runs |
|---|---|---|---|
| No facts | 41, 41, 41, 41, 41 | 0 | 0 |
| Facts | 35, 36, 35, 36, 35 | 1 | 0.6 on average, at most 1 (`gen-fraud-service-01`: dependency 3, application 2) |

* **Jev barely varies on this set.** The ±2 noise margin is larger than
  anything seen here. It stays at 2 because the 3 Dec pair did differ by 2,
  but on this set a difference of 2 or more is very unlikely to be chance.
* **Without facts the drafts really are a little worse.** Each draft gets
  1–2 alerts wrong that the built-in got right in all 5 runs, and none
  gets right an alert the built-in always misses. Three of the five drafts
  answer `profile-01` (card authorisation timeouts) as `application`.
* **With facts the drafts really are better.** Each draft gets 2–3
  alerts right that the built-in missed in all 5 runs, and they're mostly
  the same alerts: `gen-checkout-api-02` in 5 of 5 drafts, `cal-13` and
  `cal-01` in 4 of 5. The drafts lose at most 2 the other way. Four of the five
  drafts (38, 38, 38, 39) score above the built-in's best (36).
* **So the drafted wording helps where it matters most:** when live triage
  gives Jev the facts and those facts pull an alert toward the wrong
  category. Without facts it costs about one alert.

Each draft was scored only once. Its own run-to-run variation is assumed to
be like the built-in's.

## Identity-only facts, and alerts where facts should help (2026-12-06)

This tests whether Jev should get only the service's identity (tier and
purpose), without dependencies or failure modes.

`backend/samples/profiles/shopfast-20261203-extra-alerts.json` adds 12
hand-written alerts (pass it as a second `--overrides`):

* 8 **indirect** alerts point at a dependency without naming it: a Postgres
  port, a Redis error, an SMTP 421, "acquirer gateway", "risk scoring calls",
  "the payments backend".
* 4 **decoys** look like a dependency problem but aren't: a code exception
  after a deploy, an evicted node, a retry bug that mentions the acquirer, a
  `KeyError` after a schema change.

The built-in was run 3 times on each arm with the settled labels and failure
modes held out (`scripts.builtin_repeats --arms no_facts identity facts`).
That took 477 Jev calls with no failures. Data:
`docs/calibration/builtin-repeats-20261206-1544.json`.

| Built-in, 3 runs | Category: original (41) | Indirect (8) | Decoys (4) | All (53) | Severity exact (53) | Missed serious | Sent to a person |
|---|---|---|---|---|---|---|---|
| No facts | 41, 41, 41 | 6 | 4 | 51 | 33 | 0 | 15 |
| Identity (tier, purpose) | 41, 41, 41 | 6 | 4 | 51 | 36 | 0 | 18–19 |
| Full facts | 35–36 | 7 | 4 | 46–47 | 33–34 | 0 | 17–21 |

* **Identity-only matches no facts on category and is better on severity.**
  It gave the same category on every alert in every run, and 3 more
  severities exactly right, since the tier tells Jev how much the service
  matters. It sends 3–4 more alerts to a person.
* **The full facts help on one alert and hurt on five or six.** `ind-04`
  (`ECONNRESET` from `:6379`) becomes `dependency` only when Jev can see
  `redis-cache`. Without the facts it reads as `database`. The same five or six
  original alerts as before are still pulled to dependency, database or
  security.
* **Most indirect alerts need no dependency list.** Jev reads `:5432`, an
  SMTP 421 or "acquirer gateway" correctly without it.
* **The decoys didn't fool any arm.** Mentioning the acquirer or a deploy
  didn't pull Jev the wrong way.
* **Still wrong in every arm:** `ind-05`, the Redis `READONLY ... replica`
  error, is answered `database` even when Jev knows `redis-cache` is a cache.
  The label itself is debatable, since a replica reads like a database.

**Caveats:** there are only 12 new alerts, written by the same person who
labelled them, and 3 runs per arm. Identity-only was tested on the built-in
wording only, not on drafts.

**What it suggests:** sending Jev only the tier and purpose keeps the
category accuracy of no facts and gains on severity. The dependencies and
failure modes can then go to blast radius and review hints. This would change
`engine/service_facts.py` and the live pipeline, so it hasn't been done.

## Fewer LLM calls on routine alerts (2026-12-07)

**What was happening:** the LLM ran on most live alerts. 30 of the last 35
live analyses ran because Jev rated the alert High or Critical. Most of those
were the sample webhook alerts, which report "high" or "critical" severity
themselves, so that is the rule working as intended. The test sets hid a
second cause, because they are mostly serious alerts.

**Routine alerts:** `backend/samples/profiles/shopfast-20261203-routine-alerts.json`
adds 24 low-risk alerts: a single restart, a brief latency blip, a scheduled
certificate renewal, a heartbeat, a feature-flag change. The built-in was run
twice on each facts arm, using `scripts.builtin_repeats --only routine-` (144
Jev calls). Data: `docs/calibration/builtin-repeats-20261207-1624.json`.

* Jev handles them well. It rated none of them High, almost none reached
  escalation 0.24, and it got the severity exactly right on 17 of 24.
* The old rule still sent **40–54%** of them to the LLM, almost all because
  of a review flag (`unknown`, or low confidence). Under the old rule, every
  incident that needed review also got the AI analysis.

**The change** (`engine/triage_policy.py`, `AEGIS_REVIEW_AI`): a low-risk
incident that needs review still goes to a person, but gets the AI analysis
only on a **critical-tier** service (the default). The tier comes from the
service map (`service_tier`). `all` restores the old behaviour, and `none`
never runs the AI for reviews. Serious incidents (severity High or above, or
escalation ≥ 0.24) always get the analysis. The incident page now says why
an unsure low-risk incident has no AI analysis.

Replayed with `engine.calibration.evaluate` over the saved answers. The gate
counts any serious alert the AI skips as missed, even if a person reviews it.

| AI runs (live facts) | Routine (24) | Earlier set (53, mostly serious) | Missed serious | Sent to a person |
|---|---|---|---|---|
| `all` (old) | 9–10 | 44–45 | 0 | unchanged |
| **`critical` (new default)** | **5** | 43 | **0** | unchanged |
| `none` | 1 | 42 | 0 | unchanged |

**Live check** (the real pipeline with real Jev, Neo4j and Groq; nothing
stored; `docs/calibration/live-review-ai-20261207.json`):

* The LLM ran on 6 of the 24 routine alerts. The old rule would have run it
  on 10.
* The 4 it skipped (`routine-12`, `13`, `16`, `23`) are uncertain alerts on
  standard-tier services. They still go to a person.
* All 4 serious alerts tried (`cal-07`, `ind-01`, `ind-05`, `ind-06`) got the
  analysis.

In a mix of 80% routine and 20% serious alerts, the LLM would run on roughly
a third of alerts instead of half.

**Still open:** `routine-24` (a feature flag enabled by the release pipeline,
labelled `unknown`) is answered `application` with confidence, so it isn't
reviewed. That's a label and wording question, not this rule.

## In the dashboard

| Page | Who | What |
|---|---|---|
| Triage questions | everyone reads, admins change | versions, differences from the active or built-in wording, manual editor, calibration steps as they run, gate results with every alert tested, a final review (editor, approve, activate) when the gate passes, and an alert-by-alert explanation with next steps when it fails; roll back to version 0 |
| System profile | admins | check a YAML/JSON profile with optional Markdown notes, see what's in it, upload, optionally import its services |
| Services | everyone reads, admins change | tier, purpose, known failure modes and dependencies |

An incident's details show the question-set version used and the affected
service's facts. The versions page shows the escalation threshold the backend
is really using. `POST /triage/profiles/validate` is the dry run behind the
profile check; `PATCH /services/{id}` also takes `purpose` and
`known_failure_modes`.

## Not built yet

- AI drafting in the dashboard (API and script only, on purpose: the built-in
  wording is the default).
- System-specific sub-categories (open question 3 in the design).
