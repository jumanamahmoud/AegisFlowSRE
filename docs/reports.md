# Reports (module 13)

How quickly incidents are picked up and fixed, how many there are, how often
paging escalates, and how the triage is doing (FR-27, part of FR-49). The
**Reports** page is for everyone who can sign in. It says nothing about
individual people.

## Setting it up

Paste `supabase/migrations/20261229100000_phase13_reports.sql` into Supabase →
SQL Editor → Run. The report works without it; only **Leave out** needs it.

## What a report covers

The incidents **opened** in the last 7, 30 or 90 days, or on days you choose (a
year at most), in your own time zone. Each number is shown with the same number
of days before it. The charts show days for up to 14 days, and weeks from
Monday above that.

| Number | What it means |
|---|---|
| Time to pick up | From when the incident opened until it was first moved to Mitigating |
| Time to fix | From when it opened until it was first moved to Review |
| Escalated | Paged incidents that went past the first step, because nobody picked them up in time |
| AI analysis ran | Of the incidents the quick triage rated |
| Triage corrected | A person changed the type of problem or the severity |
| Serious, but rated too low | A person raised it to High or Critical |

- **Median, not average.** It is the middle value: half took less time, half
  took more. One incident forgotten for a week would ruin an average. The
  slowest is named beside it.
- **Incidents still waiting** have no time yet. The page says how many there
  are, because a good median can hide them.
- **Reopened incidents** count with their first times.
- Times come from the timeline. Changes made by a database migration are not
  counted as someone picking an incident up.
- With only a few incidents, a median says little. The page shows how many it
  is based on.

## Leaving out tests

A responder can leave an incident out on the Reports page, or on the incident's
Overview. It stays in the list, marked **Left out**, and the page says how many
there are. **Count it again** undoes it. Both are on the incident's timeline.

## Download

**Download CSV** gives every incident of the report, one per row, for Excel or
another spreadsheet. Its dates are in UTC. Text that a spreadsheet would run as
a formula is kept as text.

## API

| Request | Who |
|---|---|
| `GET /reports?days=30&time_zone=Europe/Paris` | viewer |
| `GET /reports?from=2026-12-01&to=2026-12-15` | viewer |
| `PUT /incidents/{id}/left-out-of-reports` with `{"left_out": true}` | responder |

A report reads at most 5,000 incidents, the days before included. Above that it
asks for fewer days instead of showing part of them.
