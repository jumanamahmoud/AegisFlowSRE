# On-call and escalation (Phase 7: FR-20, FR-21)

Who answers when a serious incident comes in, and what happens when nobody
does. Everything is on the **Schedule** page of the dashboard; administrators
change it, everyone else can see it.

## Setup

1. Apply `supabase/migrations/20261216000000_phase7_oncall.sql`. It adds the
   tables, two empty schedules (Primary and Secondary) and the Default
   escalation policy, with **paging off**.
2. Optional, for email: the SMTP settings in `backend/.env` (see
   `docs/people.md`), and `DASHBOARD_URL` (default `http://localhost:3000`)
   so links in emails open the dashboard. Without SMTP, pages still show
   in the dashboard.
3. On the On-call page: put people in the schedules' rotations, check the
   Default policy, then **Turn paging on**.

## Schedules (FR-20)

A schedule is a weekly rotation:

- an ordered list of people (active responders; administrators are never paged). Each
  person is on call for a week, then it hands over to the next, in turn;
- the first handover (a date and a time) and the time zone that time is in.
  The handover keeps its local time across daylight-saving changes (09:00
  stays 09:00);
- **cover**: someone else is on call from one time to another ("Sam covers
  20-22 Dec"), up to 60 days. Cover beats the rotation; if two overlap, the
  one added last wins.

The page shows who is on call now and until when, who is next, the next four
weeks, and the cover. All times are shown in your own time zone.

## Escalation (FR-21)

- **What pages:** an incident rated **High or Critical** (severity 1-2) that
  is still Open, opened after paging was turned on for its policy. Turning
  paging on never pages for older incidents.
- **Policies:** the Default policy covers every service; a policy can be added
  for some services, which then use it instead. Each policy is a list of up
  to 6 steps. A step pages one of:
  - whoever is on call on a schedule;
  - all active responders;
  - one person.

  After each step's wait, the next step is paged. The last step is repeated
  `repeat` more times, then paging ends ("Nobody picked it up").
- **Default policy:**
  - Primary on-call straight away;
  - Secondary on-call after 5 minutes;
  - all active responders after 15 minutes, again after 25 and 35.
- **A step with nobody to page** (an empty rotation, or the person was
  switched off) is skipped and noted on the timeline, but the next step still
  waits for its own time: with Secondary empty, all responders are paged
  at 15 minutes, as the policy says, not at 5. If nobody at all could be paged,
  paging ends with "Nobody could be paged".
- **Stopping:** picking the incident up (Open → Mitigating) acknowledges it
  and stops paging. Closing it, rating it below High, or turning paging off
  also stops it.
- **Being paged** means:
  - a notification in the dashboard: the bell at the top of every page. It shows
    the incident, how long until it escalates, and a Pick up button;
  - a desktop pop-up, while AegisFlow is open in any browser tab, once
    you've turned desktop notifications on (in the bell, or on My account);
  - an email, with times in your time zone, a link to the incident and what
    happens if nobody picks it up.

  From the email or the pop-up it is two clicks to pick it up: open the
  incident, move it to Mitigating.
- **On the incident's page:** an "On-call paging" card says who was paged,
  at which step, and what happens next. Every page, skipped step and stop is
  on the timeline (`incident.paged`, `incident.page_skipped`,
  `incident.paging_stopped`, `incident.paging_exhausted`). Changes to
  schedules, cover and policies are on the audit trail (`oncall.*`,
  `escalation.*`).

## Time zones

Each person's time zone is taken from their browser whenever they open the
dashboard (`PUT /auth/me {"time_zone": ...}`). It is shown on My account and
used for the times in their on-call emails. The dashboard itself always shows
times in the browser's own zone. A schedule's handover time is in the
schedule's own zone, which defaults to the zone of the administrator who
creates it.

## How it runs

`services/escalation.py` runs in the backend: a pass every 15 seconds
(`ESCALATION_TICK_SECONDS`), and straight after an analysis rates an incident
High or Critical. Each incident has one paging record (`incident_pages`), and
each step is claimed before anyone is paged, so a restart or two passes at
once never page the same step twice. `ESCALATION_LOOP=off` stops a backend
from paging (e.g. a second copy). Until the migration is applied, the
loop logs one warning and checks again every 5 minutes.

## Home view (FR-56, light)

Responders see **Your on-call** at the top of Alerts &
tickets:

- whether you're on call now, or your next shift;
- the incidents paging you;
- links to the incidents assigned to you, unassigned open ones and the
  review queue (`/alerts?assigned=me`, `?assigned=none&status=open`,
  `?review=1`).

## API

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/oncall/people` | viewer | people who can be on call |
| GET | `/oncall/schedules?days=28` | viewer | schedules, now, next, shifts, cover |
| POST / PUT / DELETE | `/oncall/schedules[/{id}]` | admin | change schedules (a schedule a policy pages can't be deleted) |
| POST | `/oncall/schedules/{id}/overrides` | admin | add cover |
| DELETE | `/oncall/overrides/{id}` | admin | remove cover |
| GET | `/oncall/policies` | viewer | policies with each step in words |
| POST / PUT / DELETE | `/oncall/policies[/{id}]` | admin | change policies (the default stays) |
| GET | `/oncall/incidents/{id}` | viewer | an incident's paging |
| GET | `/oncall/me` | viewer | your shifts and what's paging you |
| GET | `/notifications` | viewer | your notifications (each with its incident, and when it escalates while it is paging you) and unread count |
| POST | `/notifications/read` | viewer | mark some (`ids`) or all read |

## Not built yet

- Desktop notifications while no AegisFlow tab is open (needs Web Push).
- Full role home views for administrators and viewers (FR-56).
