# People and accounts (FR-32, FR-47, FR-55)

Everyone signs in with an email and a password. Each account has one role:

| Role | Can |
|---|---|
| Viewer | look at everything, change nothing |
| Responder | also work on incidents: file tickets, pick up, assign, correct triage, plan maintenance, write runbooks |
| Administrator | also manage people, monitoring-tool keys, the service map and triage setup |

## Adding a person (Admin page → People → Add a person)

1. Enter their email, an optional name (shown instead of the email, e.g. in
   "Assigned to"), and their role. The role applies straight away.
2. Choose how the invitation goes out:
   - **By email** (default). Supabase sends it. If Supabase refuses (its
     built-in mailer only sends to members of the Supabase project's team and a
     few emails an hour), AegisFlow says why and shows a link instead.
   - **Give me a link.** No email; the link is shown to you once, to pass on.
3. The person opens the link, lands on the dashboard's **/welcome** page,
   chooses their own password (at least 10 characters) and goes to the
   dashboard. Nobody else ever sees the password.

The link works once, for 24 hours (Supabase's default). It is never stored or
logged by AegisFlow. Anyone holding it can set the password, so send it only
to that person.

An invitation is **accepted only when the person has chosen a password** on
/welcome. Opening the link alone doesn't count: Supabase then marks the email
confirmed and the link used, but the person has no password yet. (This
happened in the first live test, when the link was opened on a phone by
accident; some email apps and security scanners also open links by
themselves.) Their row then says "Opened the link but hasn't chosen a
password". **Email again** sends them the real invitation email once more:
Supabase won't invite an address it has already confirmed, so AegisFlow
deletes the half-used account (it has no password and nothing of its own) and
invites the address afresh, with the same role and name. Incidents assigned
to the old account move to the new one, and the audit trail records both ids.
**Get a link** for them gives a "choose your password" link instead, which
opens the same /welcome page.

While someone hasn't accepted, their row says **Invited**, with:

- **Email again** or **Get a link**: a fresh invitation. A new link replaces
  the old one.
- **Limit:** invitation emails to one address go out at most once every 10
  minutes and 5 times in any 24 hours (the first invitation counts; removing
  and adding the person again doesn't reset it). Past that the page says how
  long to wait. Get a link sends nothing, so it isn't limited.
- **Remove**: deletes the account. Only an invitation nobody accepted can be
  removed.

## Switching an account off

**Switch off** stops the person signing in (a Supabase ban) and refuses
anything they still have open on their next action. Their name stays on
incidents and the timeline, and they no longer appear in "Assigned to".
**Switch back on** undoes it. Someone who has used AegisFlow is switched off,
never deleted.

## Safety rules

- Nobody can change their own role, switch themselves off or remove
  themselves.
- Nobody can demote or switch off the **last active administrator**.
- Every role change is confirmed in a dialog first.
- **Administrator rights are guarded more strictly.** Making someone an
  administrator, inviting one, or taking the rights away needs you to type
  the person's email *and* your own password. The backend checks the
  password with Supabase, so it can't be skipped by calling the API directly.
  A wrong password is recorded as `user.reauth_failed`.
- **Every active administrator is told** when someone gains or loses
  administrator rights (made one, invited as one, demoted, switched off or
  back on), by email when notification email is set up (below). The Admin
  page also lists these changes for the last 30 days under "Administrator
  changes".
- Every change is on the audit timeline: `user.invited`,
  `user.invite_resent`, `user.joined` (chose a password), `user.role_changed`, `user.disabled`,
  `user.enabled`, `user.removed`, `user.renamed`, `user.password_reset_requested`,
  `user.reauth_failed`, with who did it.

Later options, not built yet: a second administrator approving every new
administrator (with the approvals work in module 11), and a waiting period
before a new administrator's rights take effect.

## My account (click your name in the top bar)

Anyone signed in can:

- **Change their name.** It's shown on incidents and in the people list. The
  welcome page asks for it when someone accepts an invitation (pre-filled if
  the administrator typed one).
- **Change their password.** They type the current one first.
- **Sign out everywhere.** This ends every session on every device,
  including the current one.

Their email and role are shown but only an administrator can change the role.

## Forgot password

"Forgot password?" on the sign-in page asks for an email and sends a "choose a
new password" link that opens the same /welcome page.

- The reply is the same whether or not the address has an account, so it
  can't be used to find out who has one.
- Nothing is sent to a switched-off account.
- At most one email per address every 10 minutes and 5 a day. Past that,
  the reply is still the same, but nothing more is sent.
- The email uses Supabase's **Reset password** template (Authentication →
  Emails → Templates). Word it like the invitation, e.g. subject
  `Choose a new AegisFlow password`, and keep `{{ .ConfirmationURL }}`.

## Notification email (optional)

Supabase only sends sign-in emails. For the "administrator rights changed"
notices, the backend sends its own email through SMTP. Add these to
`backend/.env`; the same Gmail account and App password as in Supabase work:

```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=you@gmail.com
SMTP_PASSWORD=<the 16-character App password>
SMTP_FROM=AegisFlow <you@gmail.com>
```

Restart the backend after changing `.env`. Without `SMTP_HOST`, nothing is
emailed: the changes are still on the Admin page and the audit trail.

## Setup (once per Supabase project)

1. Apply `supabase/migrations/20261214000000_people_admin.sql` and
   `20261214010000_invite_accepted.sql`.
2. In Supabase → Authentication → URL Configuration, add the dashboard's
   welcome page to **Redirect URLs**, for every address the dashboard is
   opened on, e.g. `http://localhost:3000/welcome`. Without it, Supabase
   sends the person to the Site URL instead, and the link can't be used.
3. For real email invitations, connect an email provider (below). Until
   then, use links.

## Sending invitations through Gmail

AegisFlow asks Supabase to send the invitation, so this is set up in Supabase
only; no AegisFlow setting changes. Gmail suits development and demos. For
production, use a transactional email service (for example Resend, SendGrid
or Brevo) with the same settings form.

1. **On the Google account that will send the emails:** turn on 2-Step
   Verification, then create an **App password** (Google Account → Security →
   2-Step Verification → App passwords). Name it "AegisFlow Supabase". Google
   shows a 16-character password once. It is not your Google password; keep it
   out of every file and chat.
2. **In Supabase → Authentication → Emails → SMTP Settings**, turn on custom
   SMTP and fill in:

   | Field | Value |
   |---|---|
   | Sender email | the Gmail address |
   | Sender name | AegisFlow |
   | Host | `smtp.gmail.com` |
   | Port | `465` |
   | Username | the Gmail address |
   | Password | the app password from step 1 |

   Save.
3. **Rate limit:** Authentication → Rate Limits → "emails sent per hour" (30
   by default once custom SMTP is on). Gmail itself allows about 500
   recipients a day on a personal account.
4. **Template (optional):** Authentication → Emails → Templates → "Invite
   user": subject `You're invited to AegisFlow`, body from
   `supabase/templates/invite.html`. Keep `{{ .ConfirmationURL }}`; it is the
   link. Every invitation email, including Email again, uses this template.
5. **Test:** Admin page → Add a person → By email. The confirmation says
   "Invitation emailed to …". If Supabase reports a problem instead, the page
   shows it and gives a link; check the SMTP fields and Authentication → Logs.

To stop using Gmail, revoke the app password in the Google account; Supabase
then can't send, and AegisFlow falls back to links.

Accounts can still be added in the Supabase console (Authentication → Add
user); they start as viewers.

## API (administrators)

```http
GET    /admin/users                     every account with role, status, name, last sign-in, link_opened
POST   /auth/welcome                    (the invited person) I've chosen my password: invitation accepted
POST   /admin/users                     {"email", "role", "display_name"?, "delivery": "email"|"link", "redirect_to"}
POST   /admin/users/{id}/invite         {"delivery", "redirect_to"}: a fresh invitation (only while invited; emails limited, 429)
POST   /admin/users/{id}/disable        switch off
POST   /admin/users/{id}/enable         switch back on
DELETE /admin/users/{id}                remove an invitation nobody accepted
PUT    /admin/users/{id}/role           {"role", "password"?}: password needed when admin rights change
GET    /admin/admin-changes             who gained or lost administrator rights in the last 30 days
GET    /auth/me                         (anyone) me, with my name
PUT    /auth/me                         (anyone) {"display_name"}: change my name
POST   /auth/forgot-password            (no sign-in) {"email", "redirect_to"}: same reply whoever it is
```

Inviting an administrator (`POST /admin/users` with `"role": "admin"`) also
needs `"password"`.

`redirect_to` must be an `http(s)` address ending in `/welcome`. The invite
response has `delivered_by` (`"email"` or `"link"`), `link` (only for a link,
shown once) and `email_error` (why an email wasn't sent).
