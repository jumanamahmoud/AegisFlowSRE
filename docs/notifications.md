# Slack and texts (FR-22, FR-23)

When the escalation policy pages someone (see [oncall.md](oncall.md)), AegisFlow tells them in every way that is set up:

| Way | Who gets it | Needs |
|---|---|---|
| The bell in the dashboard (and a desktop pop-up, if allowed) | the people paged | nothing |
| Email | the people paged | the SMTP settings ([people.md](people.md)) |
| Slack direct message | the people paged who are on Slack | `SLACK_BOT_TOKEN` |
| Slack incidents channel | everyone in the channel: one message per incident, kept up to date | `SLACK_CHANNEL` |
| Text message | the people paged, for **Critical** incidents only, who added a mobile number and ticked "Text me when a Critical incident pages me" on My account | the Twilio settings |

Each `On-call paged` entry on the incident's timeline says how many emails, Slack messages and texts went out. If Slack or Twilio is down, the others still go out and escalation carries on.

The On-call page has a **How pages reach people** card that shows what is set up. Administrators can use it to send a test message to the Slack channel.

## Acting from Slack

Each Slack message shows the incident's severity, service, alert and status, with these buttons:

- **Pick up** (only while the incident is Open): moves it to Mitigating, assigns it to you if nobody has it, and stops the paging.
- **Move to Review** (only while it is Mitigating): the fix is in. You still close it on the dashboard, where you write down what caused it and what fixed it.
- **Open in AegisFlow**: the incident's page.

Only active **responders** can use Pick up and Move to Review. Slack works out who you are from your email, so your Slack email must be the one you sign in to AegisFlow with. Each change goes on the timeline under your name, with the note "From Slack". Only you see Slack's reply, for example "Nothing changed: the incident is already Mitigating (ana@example.com)." if someone was quicker.

All the messages about an incident (the direct messages and the channel message) are updated whenever the incident changes, whether the change came from Slack or the dashboard. When paging stops, the messages say why.

## Setting up Slack

AegisFlow uses **Socket Mode**: the backend connects out to Slack, so this works on a PC without a public address.

1. Go to https://api.slack.com/apps → **Create New App** → **From a manifest**, pick your workspace, and paste:

   ```yaml
   display_information:
     name: AegisFlow
   features:
     bot_user:
       display_name: AegisFlow
       always_online: true
   oauth_config:
     scopes:
       bot:
         - chat:write
         - im:write
         - users:read
         - users:read.email
   settings:
     interactivity:
       is_enabled: true
     socket_mode_enabled: true
   ```

2. **Basic Information → App-Level Tokens → Generate Token and Scopes**. Name it `socket` and add the scope `connections:write`. Copy the `xapp-…` token into `SLACK_APP_TOKEN`.
3. **Install App → Install to Workspace**. Copy the **Bot User OAuth Token** (`xoxb-…`) into `SLACK_BOT_TOKEN`.
4. Create the incidents channel, for example `#incidents`. Invite the app with `/invite @AegisFlow`. Then copy the channel's id from **channel details**, at the bottom (it looks like `C0123ABCD`), into `SLACK_CHANNEL`.
5. Restart the backend. The log says `Slack connected (Socket Mode).` On the On-call page, select **Send a test to Slack**.
6. Each person can select **Find me in Slack** on My account. This also happens by itself the first time they are paged.

`SLACK_LOOP=off` stops a copy of the backend listening for button clicks. This is useful when two copies share one Slack app, because only one should listen.

## Setting up texts (Twilio trial)

1. Sign up at https://www.twilio.com/try-twilio and get a trial phone number.
2. A trial account can only text **verified** numbers. Add each person's mobile under **Phone Numbers → Verified Caller IDs**. Trial texts begin with "Sent from your Twilio trial account".
3. Copy the **Account SID** into `TWILIO_ACCOUNT_SID`, the **Auth Token** into `TWILIO_AUTH_TOKEN`, and your Twilio number into `TWILIO_FROM` (for example `+15005550006`). Then restart the backend.
4. Each person who wants texts adds their mobile number on My account in international form (for example `+44 7700 900123`) and ticks **Text me when a Critical incident pages me**.

Phone numbers are never written to the log or the audit trail. Removing your number also turns texts off.

Without the Twilio settings, nothing is texted. People can still save their number, ready for when texts are set up.

## Data

The migration `supabase/migrations/20261218000000_phase8_slack_sms.sql` adds these:

- `user_roles.phone`, `user_roles.sms_pages`, and `user_roles.slack_user_id` (the Slack member id, found by email and remembered);
- `slack_messages`: each Slack message posted about an incident (its channel and timestamp), so it can be updated. Only the backend can read or write it.
