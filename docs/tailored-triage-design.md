# Design: triage questions tailored to the monitored system

**Status:** steps A–F are built on the `phase-5-triage-ui` branch (not merged into `main`); how to use it: [tailored-triage.md](tailored-triage.md). The dashboard (step F) has a manual editor; AI drafting stays in the API and script. Still for discussion with the supervisor (section 14).
**Related requirements:** FR-28 (feedback tunes triage), FR-29 / FR-30 (service map and catalog import), FR-17 (audit timeline), NFR AI safety and auditability.

## 1. The idea in one paragraph

Today every organisation would get the same three generic Jev questions. This
design lets an administrator upload a short **system profile** (the services,
what they do, how they fail and what matters to the business). AegisFlow then
**drafts** a version of the triage questions worded in that system's terms. A
person **reviews** the draft, AegisFlow **calibrates** it on labelled sample
alerts, and only then can an administrator **activate** it. Nothing changes
on its own. Every version is kept, and every analysis records which version it
used.

> Jev does not "learn" the system. Its questions are sent with every call, so
> tailoring means choosing which approved question set to send.

## 2. How triage works today

[`backend/engine/jev_check.py`](../backend/engine/jev_check.py) defines one
fixed `QUESTIONS` dictionary and sends it on every call:

| Question | Jev primitive | Answer used for |
|---|---|---|
| `incident_category` | Choice: infrastructure, application, database, dependency, security, unknown | Incident category, reports (FR-27), `unknown` → human review (FR-14) |
| `severity` | Score: 4 levels, Low → Critical | Severity label, the "run AI?" rule |
| `needs_escalation` | Noul: a yes/no probability | The "run AI?" rule, escalation |

The `state` sent with the alert is only `{"alert": ..., "system": {"name": service_id}}`.

**The problem:** the wording is generic. "Database connectivity issue" doesn't
tell Jev that `payment-db` sits behind `payment-service`. "Significant customer
impact" doesn't tell it that failed card payments are this business's worst
case. In the Phase 4 calibration
([triage-calibration.md](calibration/triage-calibration.md)), Jev got the
category right for 75% of alerts and the severity exactly right for 55%, and
it tended to under-score severity.

## 3. Goals and non-goals

**Goals**

- Questions that use the monitored system's own names, failure modes and
  business priorities.
- Give Jev facts about the affected service (tier, dependencies, known
  failure modes) with every alert.
- Import services and dependencies from the same file (FR-30).
- Keep a person in control: nothing goes live without review, calibration and
  an administrator's approval.
- Full traceability: who uploaded what, who approved which version, and which
  version triaged each incident.

**Non-goals**

- Jev or the LLM changing triage while the system is running.
- Changing the **structure** of triage: the same three questions, the same
  category ids, the same 4 severity levels (see section 5).
- Changing thresholds, roles, approval rules or actions from an uploaded file.
  Those stay in `.env` and in code.
- Reading live telemetry, logs or wikis. The profile is a short, curated file.

## 4. Overview

```
 admin uploads           AegisFlow                        admin              admin
 system-profile.yaml                                      reviews            approves
        │                                                    │                  │
        ▼                                                    ▼                  ▼
 ┌─────────────┐   ┌──────────────┐   ┌───────────────┐   ┌──────────────┐   ┌──────────┐
 │ 1. Validate │──►│ 2. Import    │   │ 3. Draft      │──►│ 4. Calibrate │──►│ 5. Active │
 │  (schema,   │   │  services &  │   │  questions    │   │  draft vs    │   │  pinned   │
 │   limits)   │   │  deps (opt.) │   │  (Groq, JSON) │   │  active      │   │  version  │
 └─────────────┘   └──────────────┘   └───────────────┘   └──────────────┘   └──────────┘
        │                                    ▲                                     │
        └──────── profile stored ────────────┘                                     ▼
                  (as data)                                      classify() sends the active
                                                                 questions + the service's facts
```

1. **Validate** the file against a strict schema with size limits.
2. **Import**, if the admin ticks it, the services and dependencies into
   Neo4j, keeping history (FR-30).
3. **Draft** a question set with the LLM. The output must match a fixed JSON
   shape and is rejected otherwise.
4. **Calibrate** the draft and the active set on the same labelled alerts,
   and show the results side by side.
5. **Activate:** an administrator approves, and the version becomes the one
   `classify()` uses. The previous version is retired, not deleted.

## 5. What can be tailored, and what is fixed

The rest of AegisFlow depends on the *shape* of the answers, so the shape is
fixed and only the *wording* changes.

| Fixed (validated, can't be changed by a draft) | Tailored |
|---|---|
| The three question ids and their primitives | Each question's `instructions` |
| Category ids: `infrastructure`, `application`, `database`, `dependency`, `security`, `unknown` | Each category's description, with examples from this system |
| `unknown` is always present | |
| Exactly 4 severity levels, in order Low, Moderate, High, Critical | What each level means for this business |
| The Noul stays a yes/no escalation question | Escalation hints (what always needs a person now) |

Why fixed categories? Reports (FR-27), the review rule (`unknown`),
calibration and the dashboard all count by category id. New sub-categories
could be added later as an *extra* field without breaking those. They're out of
scope here (see open question 3).

## 6. The system profile file

YAML or JSON, at most **64 KB**, validated with Pydantic. Example (the
services match the seeded demo service map):

```yaml
version: 1
system:
  name: ShopFast
  description: Online shop. Customers browse, check out and pay by card.
  business_hours: "08:00-22:00 Europe/London"
  worst_outcomes:
    - Customers can't pay (direct revenue loss)
    - Orders are taken but not fulfilled
services:
  - id: payment-service
    name: Payment Service
    tier: critical
    purpose: Authorises card payments through the card provider.
    depends_on:
      - { target: payment-db, kind: external, protocol: TCP }
      - { target: card-provider-api, kind: external, protocol: HTTPS }
    known_failure_modes:
      - payment-db connection pool exhausted
      - card provider timeouts or 5xx responses
  - id: checkout-service
    name: Checkout Service
    tier: critical
    purpose: Builds the basket and starts the payment.
    depends_on:
      - { target: payment-service, protocol: gRPC }
      - { target: order-service, protocol: gRPC }
  - id: inventory-service
    name: Inventory Service
    tier: standard
    purpose: Stock levels shown on product pages.
    known_failure_modes:
      - disk full on the inventory host
escalation_hints:
  - Anything stopping card payments needs a person immediately, at any hour.
  - Inventory problems can wait for business hours unless checkout is affected.
sample_alerts:             # optional: labelled alerts for calibration
  - service_id: payment-service
    alert: "card-provider-api: 40% of authorisations timing out for 5 minutes"
    expected_category: dependency
    expected_severity: 3
```

**Validation rules**

- Unknown top-level keys are rejected, so a typo can't be silently ignored.
- Ids are lowercase `[a-z0-9-]`, at most 100 characters; `tier` is one of
  `critical`, `standard` or `low`.
- Free-text fields have a maximum length (descriptions 500 characters, list
  items 200) and list sizes are capped (e.g. 200 services, 20 failure modes
  per service).
- `sample_alerts` uses the same format as
  [`backend/samples/calibration/alerts.json`](../backend/samples/calibration/alerts.json).
- The file is stored as uploaded, with its SHA-256 hash and the uploader, so
  any version can be traced back to the exact file.

**Untrusted text.** Free text in the profile is treated like alert text.
Before it reaches an LLM it goes through the same sensitive-value removal as
alerts. It is wrapped as quoted data, with an instruction that it can't change
the task. Nothing in the profile can reach thresholds, roles, approvals or
actions: the schema has no fields for them.

## 7. Drafting a question set

Started by an administrator (`POST /triage/question-sets/draft`), not
automatically.

**Input to the LLM** (the Groq models already in use):

- the current active question set (the "base")
- the validated profile, as quoted JSON
- the fixed rules from section 5

**Output:** JSON with exactly this shape. Anything else is rejected:

```json
{
  "incident_category": {
    "instructions": "...",
    "criteria": {
      "infrastructure": "...", "application": "...", "database": "...",
      "dependency": "...", "security": "...", "unknown": "..."
    }
  },
  "severity": {
    "instructions": "...",
    "levels": ["Low – ...", "Moderate – ...", "High – ...", "Critical – ..."]
  },
  "needs_escalation": { "instructions": "..." },
  "rationale": "Short explanation of what was tailored and why."
}
```

**Checks before the draft is saved:**

- exactly the fixed ids; `unknown` present; exactly 4 severity levels
- length limits: instructions at most 600 characters, each criterion at most
  300
- no service id may appear that isn't in the profile or the service map, so
  the model can't invent services
- the `unknown` description must still say "can't be determined", so the
  review rule keeps working

**Example of a tailored draft** (excerpt, for the profile above):

| | Generic (today) | Tailored draft |
|---|---|---|
| `dependency` | A downstream third-party or internal service is failing. | A service this one relies on is failing: e.g. the card provider API timing out for payment-service, or payment-service errors seen by checkout-service. |
| `database` | Database connectivity, query, or data-integrity issue. | Problems with a database: e.g. payment-db connection pool exhausted, slow queries, replication lag. |
| Severity: Critical | Full or near-full outage with major business impact. | Customers can't pay or check out at all, or orders are lost. |
| Severity: High | Significant customer impact, partial outage. | Some payments or checkouts fail, or order fulfilment is stopped. |
| Escalation | Does the alert require immediate escalation…? | …Anything that stops card payments needs a person now at any hour; inventory-only problems can wait for business hours unless checkout is affected. |

## 8. Versions and storage

A new Supabase table (migration), with row-level security on and access only
through the backend's secret key, like the other tables:

```sql
create table public.triage_question_sets (
  id              uuid primary key default gen_random_uuid(),
  version         int  not null unique,          -- 1, 2, 3 ... (0 = built-in)
  status          text not null check (status in ('draft','approved','active','retired','rejected')),
  questions       jsonb not null,                -- the shape in section 7
  rationale       text,
  profile_id      uuid references public.system_profiles(id),
  calibration     jsonb,                         -- results of section 9
  created_by      text not null,
  created_at      timestamptz not null default now(),
  approved_by     text,
  approved_at     timestamptz,
  activated_at    timestamptz
);
-- at most one active version
create unique index triage_question_sets_one_active on public.triage_question_sets ((true)) where status = 'active';

create table public.system_profiles (
  id          uuid primary key default gen_random_uuid(),
  sha256      text not null,
  content     jsonb not null,                    -- the validated profile
  uploaded_by text not null,
  uploaded_at timestamptz not null default now()
);

alter table public.incident_analyses add column question_set_version int;
```

**Lifecycle:** `draft` → `approved` (after review and calibration) →
`active`. The previously active version becomes `retired`. Drafts can be
`rejected`. Nothing is deleted.

The built-in questions in `jev_check.py` stay as **version 0**: the fallback,
and the starting point for the first draft.

## 9. Calibration gate

This reuses the Phase 4 calibration
([`engine/calibration.py`](../backend/engine/calibration.py)), extended to
accept a question set:

- The labelled alerts are the 20 standard ones plus the profile's
  `sample_alerts`.
- It runs **both** the draft and the active version on the same alerts and
  reports them side by side: category accuracy, exact severity, severity
  within one level, **serious alerts that would skip the AI analysis**,
  `unknown` alerts not sent to review, and the number of reviews and AI runs.

**A draft can be approved only if:**

1. no serious alert would skip the AI analysis (must be 0)
2. every `unknown` alert still goes to review
3. category accuracy is no worse than the active version's

Admins see why a draft fails these and can still reject it or re-draft. They
can't override rule 1.

## 10. Using the active version

- `classify()` sends the **active** question set instead of the hard-coded
  one. The set is cached for about 60 seconds, and switching versions clears
  the cache.
- If loading fails, AegisFlow logs a warning and falls back to version 0.
  Triage never stops because of this feature.
- **More facts in `state`:** the affected service's tier, purpose, direct
  dependencies (already looked up in the pipeline's `enrich_with_graph` step)
  and known failure modes from the profile:

  ```python
  state = {
      "alert": alert,
      "system": {
          "name": service_id,
          "tier": "critical",
          "purpose": "Authorises card payments through the card provider.",
          "depends_on": ["payment-db", "card-provider-api"],
          "known_failure_modes": ["payment-db connection pool exhausted", "..."],
      },
  }
  ```

  This helps even with the generic questions, so it can ship first (section
  13).
- Each analysis stores `question_set_version`, and the `triage.completed`
  timeline event includes it.

## 11. API and dashboard

| Endpoint | Role | Does |
|---|---|---|
| `POST /triage/profiles` | admin | Upload and validate a profile; optionally import its services (FR-30) |
| `POST /triage/question-sets/draft` | admin | Draft a question set from a profile |
| `GET /triage/question-sets` | viewer | List versions and their status |
| `GET /triage/question-sets/{version}` | viewer | One version, with calibration results and a comparison with the active one |
| `POST /triage/question-sets/{version}/calibrate` | admin | Run the calibration gate |
| `POST /triage/question-sets/{version}/approve` | admin | Approve (only if the gate passed) |
| `POST /triage/question-sets/{version}/activate` | admin | Make it the active version |
| `POST /triage/question-sets/{version}/reject` | admin | Reject a draft |

**New audit events:** `triage.profile_uploaded`,
`triage.question_set_drafted`, `triage.question_set_calibrated`,
`triage.question_set_approved`, `triage.question_set_activated`,
`triage.question_set_rejected`.

**Dashboard: an admin "Triage setup" page**

1. Upload a profile, then see what was found: N services, M dependencies, K
   sample alerts. Optionally import the services.
2. "Draft questions": show the draft next to the active version, with the
   wording differences highlighted.
3. "Run calibration": show the side-by-side table and the gate results.
4. "Approve and activate", with a confirmation dialog.

The incident page shows "Triaged with question set vN".

## 12. Safety and risks

| Risk | How it's handled |
|---|---|
| Hidden instructions inside the profile | The profile is quoted data; sensitive values are removed; the schema has no fields for rules or thresholds; the LLM output is schema-checked |
| The LLM invents services or drops `unknown` | Output validation (section 7) |
| A worse question set goes live | Calibration gate, human approval, a single active version, and one-click rollback to a previous version |
| The profile goes out of date | Versions record which file they came from; the triage setup page shows the profile's age; re-draft after big system changes |
| Too much text costs tokens | Size and length limits; drafting is a rare admin action, not per alert |
| Explaining a past result | `question_set_version` on every analysis, and full audit events |
| A version fails to load at runtime | Fallback to version 0, with a logged warning |

## 13. Delivery plan

The work splits into independent pieces, smallest and most useful first:

| Step | What | Size | Notes |
|---|---|---|---|
| A | Richer `state`: tier, dependencies, purpose sent to Jev | Small | Uses the service map only; no profile needed. Re-run calibration to measure the gain |
| B | Profile upload, validation and service import | Medium | Delivers FR-30 |
| C | Question-set table, version 0, `classify()` using the active version, recording the version per analysis | Medium | No LLM yet: an admin can write a version by hand |
| D | LLM drafting with output validation | Medium | |
| E | Calibration gate comparing draft and active | Small | Extends `engine/calibration.py` |
| F | Triage setup page in the dashboard | Medium | After Phase 6 |

**Tests**

- Schema validation, including bad and oversized files.
- Draft validation, including the model returning wrong ids, missing
  `unknown`, invented services, or instructions hidden in the profile.
- The gate rules.
- `classify()` falling back to version 0.
- The one-active-version database rule (live integration test).
- Calibration before and after, reported like
  [triage-calibration.md](calibration/triage-calibration.md).

## 14. Open questions for the supervisor

1. Is this in scope as an extension of FR-28/FR-30, and if so in which week?
   Steps A and B could go with FR-30; C–F need extra time.
2. Should drafting be allowed to use an LLM at all, or should admins write
   versions by hand (steps C + E only)?
3. Should we later allow system-specific **sub-categories** (e.g.
   `dependency/card-provider`) as an extra field, keeping the base categories
   for reports?
4. Is "no worse category accuracy" the right approval bar, given only 20–30
   labelled alerts?
5. Who labels the profile's sample alerts? The labels decide calibration, so
   they need a responder's judgement.
