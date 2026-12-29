# Status updates and postmortems (module 12)

Telling people what is going on during an incident (FR-25), and writing down
what was learned afterwards (FR-26). The AI writes first drafts; a responder
reads, changes and publishes them.

## Setting it up

1. Paste `supabase/migrations/20261228100000_phase12_communication.sql` into
   Supabase → SQL Editor → Run. **Until then no incident can be closed**,
   because closing looks for the postmortem.
2. Emails use the same mail settings as on-call pages
   (docs/notifications.md). Without them, updates are only on the Status page.
3. A second copy of the backend should have `COMMUNICATION_LOOP=off`, so only
   one sends reminders (nothing is sent twice if both do).

## Status updates

On an incident, under **Postmortem & updates**, the responder working on it:

1. chooses where things stand: *Looking into it*, *Fixing it*, *Fix in,
   checking it* or *Resolved*;
2. selects **Draft an update with AI**, or writes it;
3. checks the text and selects **Approve & post to status page**.

*Resolved* can only be said once the incident is in Review. A posted update
can't be changed; post another one to correct it.

**The Status page** is for everyone who can sign in, viewers included. A
service shows *Having problems* from the first posted update until one says
*Resolved*, or the incident is closed. An incident nobody posted about isn't
mentioned. It also shows maintenance and the last 14 days. It never shows alert
text, logs or the AI's analysis.

**By email:** people turn this on for themselves in Settings › Notifications.

**Reminders** go to the responder's bell, for High and Critical incidents, once
each: when it is picked up, when it moves to Review, and after 30 minutes
without an update.

## Postmortems

Every incident needs a published postmortem before it can be closed, whatever
its severity. For a false alarm a few sentences are enough.

| Step | Who |
|---|---|
| Draft it with the AI, or write it (once the incident is in Review) | any responder |
| Change the draft | any responder |
| Approve and publish it | the responder working on the incident |
| Correct it after that | the same; the old text stays on the timeline |

*What happened*, *Impact*, *Cause* and *Fix* can't be missing or "Not
recorded". The other parts are optional.

The AI only gets what was recorded, and writes "Not recorded" where that says
nothing. It never writes the **cause**: that is what a responder recorded, or
empty until someone writes it. The **timeline** is copied from the recorded
events. Names are used, not email addresses, and secrets are removed first.

Publishing also saves the cause and fix on the incident, which is what similar
incidents show later. Reopening an incident turns its postmortem back into a
draft.

Incidents closed before this phase stay closed; a postmortem can still be
written for them.

## Action items

Each has an owner (an active responder), a due date and a status: Open, In
progress or Done. The AI's suggestions become action items only when a person
adds them. The owner gets a notification and an email when it is given to them,
and once when it is overdue. **Action items** in the top bar lists them all.
