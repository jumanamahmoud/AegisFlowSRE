# Runbooks, similar incidents and feedback (module 10, FR-11, FR-12, FR-28)

What the team already knows about a problem, shown on the incident and given to
the AI analysis, and what responders say about the AI's answers.

## Runbooks

A runbook is a step-by-step guide for a known problem. Responders and administrators write
and edit them on the **Runbooks** page, with an optional link to a page elsewhere.
Everyone can read them; only administrators archive and restore them.

| Section | What goes in it | Needed |
|---|---|---|
| Title | the problem it solves | yes |
| Services, types of problem | where it applies | one of these, or an alert name |
| Known failures | which failures on the service's list it covers | no |
| Trigger | exact alert names, or when to use it in words | yes |
| Prerequisites | access and tools needed first, and where to get them | no |
| Checks | up to 5 questions AegisFlow answers itself | no |
| Steps | what to do, with the result to expect; or a link | yes |
| Recommended actions | roll back or restart, for a responder to ask for ([actions.md](actions.md)) | no |
| Rollback plan | how to undo the steps, or "Nothing to undo" | yes, unless it is only a link |
| Escalation path | who else to call | no |

- The **owner** is whoever wrote it.
- The escalation path also shows who is **on call now**, from the Schedule.
- **Mark as tested** records that someone followed it and it worked. After six months
  the runbook says *Not tested recently*, and after an edit *Changed since it was
  tested*. It is still suggested either way.
- Code blocks have a **Copy** button.
- **Earlier versions** shows what it said before each edit, and who saved it. If someone
  else saves it while you are editing, your save is refused instead of replacing theirs.

There is one runbook for people and for the AI. AegisFlow writes the AI's version (YAML
with a fixed name for every part) from the form, and **What the AI sees** shows it.

Prerequisites, steps and rollback have a formatting bar: headings, bold, italic,
underline, strikethrough, superscript, subscript, lists, code and links. Typing `1. ` or
`- ` starts a list, Tab indents a list item, and Enter on an empty last line leaves a
code block. Text pasted from a page or written in Markdown keeps its formatting. They are
stored as Markdown (with `<u>`, `<sup>`, `<sub>` and `<s>`, which Markdown lacks), so the
AI can read them.

### Checks

A check is a statement that is true or not:

| Look at | Example | Uses |
|---|---|---|
| A metric | *Database connections in use on payment-service is above 90%* | a metric in the service's `evidence` block |
| Logs | *The logs of payment-service contain "too many clients"* | the service's log query, last 30 minutes |
| Deploys | *payment-service was deployed in the hour before the incident* | reported deploys |

Each can say what to do if the answer is yes and if it is no. **Yes means this is the
problem** marks the checks that identify the problem; leave it off for one that only
chooses between steps.

- They run before the AI analysis, for the 10 runbooks that fit best, and again when a
  responder presses **Check again** (or **Run the checks**) on the incident. A routine
  incident without an AI analysis has only the button.
- A metric is read at the moment of checking. A metric stored as a ratio is compared as a
  percentage.
- AegisFlow compares the numbers, not the AI. Checks only read, and only what the system
  profile already sets up: a runbook can't hold a query of its own.
- A check that can't be read says **Unknown** and why. It counts neither for nor against
  the runbook, and the AI is told not to guess.
- They share the time limit for evidence (`AEGIS_EVIDENCE_TIMEOUT_S`, 5 seconds in all).
- Editing the runbook makes earlier answers outdated: they stay visible, with a note.

### Known failures

The **Services** page lists each service's known failures with the runbook that covers
them, or *No runbook yet*. Rewording a failure there breaks the link: tick it again in
the runbook.

### When it is suggested

First come runbooks whose checks **all say yes**, and last those whose checks all say no;
only checks that identify the problem count, and unknown ones are left out. Within that:

1. **The alert links to it**: a link in the alert (`runbook_url`, for example) is the
   runbook's own link, or its page in AegisFlow. The service and type don't matter then.
2. **Its alert name matches** the incident's alert. "PaymentsSlow" and "Payments slow"
   count as the same. A name of two words or more may also be part of a longer one
   ("PaymentsSlow on eu-west"). The type of problem doesn't matter then.
3. Otherwise, it must be for the incident's service (or another service in the same
   incident), or for any service, **and** for the incident's type of problem, or any
   type. If the triage chose another type, its title, or a known failure it covers, must
   share words with the alert.

A runbook for other services is never suggested unless the alert links to it. One that names only alerts, with no
service or type, is suggested only for those alerts. Archived runbooks aren't suggested,
but can still be read and restored. Changes are listed in Settings › History under
*Runbooks*.

## Cause and fix

Closing an incident asks **What caused it?** and **What fixed it?** Both are needed;
for a false alarm, say that nothing needed fixing. They can also be written while the
incident is Mitigating or in Review, and corrected after it is closed. The responder
working on the incident writes them, or any responder if nobody has it. Moving to
Review, on the dashboard or from Slack, doesn't ask.

Incidents closed before this was added have neither. Add them on the incident's
**Cause and fix** card: only then can the AI use them.

## Similar past incidents

Compared with every incident in Review or closed. One is similar when it is:

- the same alert again, or
- worded alike, on the same service or with the same type of problem, or
- on the same service with the same type of problem.

Each match says why it was chosen, and is **strong** or **partial**. There is no
percentage, because the comparison doesn't measure a probability. No AI is used for
the matching.

"Fixed in 19 min" is the time from opening until it first reached Review.

## What the AI gets

Before the AI analysis, AegisFlow picks up to 2 runbooks and 3 past incidents. Past
incidents without a recorded cause and fix are left out. They are tagged `R1`, `P1`…
and cited like evidence (`E1`…); the tags in the analysis link to the cards.

- They never reach Jev, so triage and calibration stay as they were.
- They are cleaned and marked as untrusted, like evidence. A runbook that is only a
  link gives the AI its title and trigger, not the page.
- Each section of a runbook has its own length limit for the AI (3,000 characters of
  steps, 1,000 of rollback), so long steps never push out the rollback plan.
- A runbook's checks reach the AI with their answers, what was seen, and what the runbook
  says to do. It is told to take yes and no as facts.
- If they can't be read, the analysis goes on without them and the timeline says so.
- An analysis keeps the tags it was given. New runbooks appear on the incident at
  once, without a tag; run the analysis again for the AI to use them.

## Feedback on the AI

Under an AI analysis, responders answer **Was the AI's cause right?** with Right,
Partly right or Wrong, and an optional comment. Each responder has one answer per
analysis and can change it, also after closing.

**Triage setup › AI feedback** (administrators) shows the answers by service, and
compares the triage with people's corrections. It may suggest another value for one
of the triage limits, when at least 3 corrections, and at least 10% of the cases,
point the same way. Lowering a confidence limit needs at least 10 checks, of which 90% changed
nothing. Nothing changes by itself: an administrator puts the value in
`backend/.env` and restarts the backend.

## Setting up

Apply `supabase/migrations/20261223000000_phase10_knowledge.sql`, then
`20261223100000_runbook_sections.sql` and `20261223200000_runbook_checks.sql`, and restart
the backend. Without the last two, runbooks can be read but not saved. Without the first, incidents and analyses still
work, but runbooks and feedback show an error and **incidents can't be closed**.

## API

| Endpoint | Who | What |
|---|---|---|
| `GET /runbooks`, `GET /runbooks/{id}` | viewer | list (`?archived=true` includes archived) and read |
| `POST /runbooks`, `PUT /runbooks/{id}` | responder, admin | write and change |
| `GET /runbooks/check-options` | responder, admin | metrics and logs a check can use |
| `GET /runbooks/{id}/versions` | viewer | what it said before each edit |
| `GET /runbooks/{id}/ai-view` | viewer | the text the AI gets |
| `POST /runbooks/{id}/tested` | responder, admin | it was followed, and works |
| `POST /runbooks/{id}/archive`, `/restore` | admin | archive and bring back |
| `GET /incidents/{id}/knowledge` | viewer | runbooks and past incidents that fit |
| `POST /incidents/{id}/runbook-checks` | responder | answer the checks again |
| `PUT /incidents/{id}/resolution` | responder | write the cause and fix |
| `PATCH /incidents/{id}/status` | responder | closing takes `root_cause` and `fix` |
| `GET /incidents/{id}/feedback` | viewer | answers about its analyses |
| `PUT /incidents/{id}/analyses/{analysis_id}/feedback` | responder | give or change an answer |
| `GET /admin/ai-feedback?days=90` | admin | summary and suggestions |
