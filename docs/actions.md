# Actions with approval (module 11, FR-19, FR-23, FR-24)

A responder can **roll back** or **restart** a service from its incident. AegisFlow never
runs commands itself and holds no passwords to your servers. It asks a tool you already
have, and that tool does the work.

## What happens

1. **Test run.** On a *Mitigating* incident, the responder working on it selects **Test
   run** under Actions. It says what would happen, for example *v2.5.0 goes back to
   v2.4.1*, and changes nothing.
2. **Ask.** They write why. If the action only needs confirming, it starts now.
3. **Approve.** Otherwise another active responder approves it, on the incident or in
   Slack. The others are told by the bell, Slack, and email if Slack doesn't reach them.
   Nobody approves their own request. After **15 minutes** without an answer it lapses.
4. **Run, once.** The test is repeated, then the tool is asked. If the running version or
   the action's settings changed in the meantime, nothing runs and it has to be asked again.
5. **Did it work?** Two minutes after success, the checks of the runbook that fits run
   again (deploy checks are left out, and only new log lines count). If the problem still
   shows, they run once more eight minutes later.

The card shows what is waiting or running, or else how the latest action went. Earlier
results and requests that ran out of time are only on the timeline.

The incident's status stays as it is: a person moves it to Review. Every step is on the
incident's timeline.

| Rule | |
|---|---|
| Who can ask | the responder working on the incident, while it is Mitigating |
| Which services | the incident's own, those grouped into it, and the shared one they point to |
| At once | one action per service |
| The AI | can point to an action a runbook recommends; it can't ask for one, approve one or start one |

If the answer from the tool is lost, the request says **Check the service**: it may or may
not have happened, and AegisFlow never sends it again by itself. The same happens when no
result arrives within 20 minutes.

## Setting it up

1. Apply `supabase/migrations/20261224100000_phase11_actions.sql`.
2. Choose how requests are sent, below, and add the secret to `backend/.env`.
3. Restart the backend.
4. As an administrator, open **Settings › Actions** and select **Allow an action**: the
   service, the action, where it is sent, and who approves it. **Test** checks the
   connection and changes nothing.
5. Report deploys to AegisFlow ([evidence.md](evidence.md)), also after a rollback. That is
   how it knows which version ran before.
6. Optional: on a runbook, tick the action under **Recommended actions**. It then shows
   first on incidents the runbook fits.

A sensible start: restart, *the responder on the incident confirms it*; roll back, *a
second responder approves it*.

## Try it with the demo service

This needs two responder accounts, because nobody approves their own rollback.

1. Make a secret, and put it in `backend/.env` as `ACTION_SIGNING_SECRET`:

   ```powershell
   python -c "import secrets; print(secrets.token_urlsafe(32))"
   ```

2. Restart the backend. Then start the demo with the same secret and an API key made for
   any source:

   ```powershell
   $env:ACTION_SIGNING_SECRET = "<the same secret>"; $env:AEGIS_API_KEY = "<key>"; python monitoring/fake_payment_service.py
   ```

   It says `Actions: http://127.0.0.1:9101/actions`.
3. In Settings › Actions, allow *Roll back* and *Restart* on `payment-service`, as a signed
   web request to `http://127.0.0.1:9101/actions`. Select **Test** on each.
4. AegisFlow only knows versions it was told about. Press Enter in the demo until v2.4.1
   and then v2.5.0 have been reported (three times from a fresh start).
5. File a ticket about payment-service, pick it up, and test, ask and approve the rollback.
   The demo switches back to v2.4.1 and its error rate falls.

## Connecting a real system

### With GitHub Actions

Best if you already deploy from GitHub. Add this to the service's repository as
`.github/workflows/aegisflow.yml`, on the branch you name in Settings, and replace the two
last commands with yours:

```yaml
name: AegisFlow action
run-name: ${{ inputs.action }} ${{ inputs.version }} (${{ inputs.request_id }})
on:
  workflow_dispatch:
    inputs:
      action: { required: true, type: choice, options: [rollback, restart] }
      service: { required: true, type: string }
      version: { required: false, type: string }
      request_id: { required: true, type: string }
permissions:
  contents: read
concurrency: aegisflow-${{ inputs.service }}
jobs:
  act:
    runs-on: ubuntu-latest   # or a self-hosted runner inside your network
    timeout-minutes: 15
    steps:
      - env:                 # as variables, never pasted into the command
          ACTION: ${{ inputs.action }}
          SERVICE: ${{ inputs.service }}
          VERSION: ${{ inputs.version }}
        run: |
          case "$ACTION" in
            rollback) ./deploy.sh "$SERVICE" "$VERSION" ;;
            restart)  kubectl rollout restart "deployment/$SERVICE" ;;
          esac
```

1. Keep the repository private. Whoever can change this workflow decides what an approval
   runs, so protect the branch.
2. Create a **fine-grained personal access token** for only these repositories, with the
   **Actions** permission set to *Read and write* and nothing else. Put it in
   `backend/.env` as `GITHUB_ACTIONS_TOKEN`.
3. In Settings › Actions choose *A GitHub Actions workflow*, and give `owner/name`,
   `aegisflow.yml` and the branch.

AegisFlow follows the run and links to it. The test run can only check that the workflow
exists and is switched on: GitHub can't say whether the version is still available, or
which one is running.

### With a signed web request

Best for a deploy tool, or a small script on your own network. AegisFlow sends a POST:

```json
{"request_id": "…", "action": "rollback", "service_id": "payment-service",
 "from_version": "v2.5.0", "to_version": "v2.4.1", "incident": "INC-90", "dry_run": true}
```

Your side must:

- **Check the signature** before anything else. `X-AegisFlow-Signature` is `sha256=` and the
  HMAC-SHA256 of the `X-AegisFlow-Timestamp` value, a dot, and the exact body, made with
  `ACTION_SIGNING_SECRET`. Refuse a timestamp more than 5 minutes old.
- **Change nothing when `dry_run` is true.** Answer
  `{"ok": true, "from_version": "v2.5.0", "to_version": "v2.4.1", "message": "…"}`, or
  `"ok": false` with the reason.
- **Do it once per `request_id`** when `dry_run` is false.
- Answer within 30 seconds:

| Answer | Means |
|---|---|
| `{"status": "done", "message": "…"}` | it worked |
| `{"status": "failed", "message": "…"}` | it didn't |
| `{"status": "accepted", "url": "…"}` | it started; the result comes later |

After *accepted*, send the result with an API key made for any source:

```
POST /action-requests/{request_id}/result
Authorization: Bearer <key>
{"status": "succeeded", "message": "3 pods on v2.4.1"}
```

`monitoring/fake_payment_service.py` is a working example: see `signed_by_aegisflow` and
`act`. The address must be https, unless it is inside your own network. Redirects are not
followed.

## Settings in backend/.env

| Setting | |
|---|---|
| `ACTION_SIGNING_SECRET` | signs web requests; at least 16 characters |
| `GITHUB_ACTIONS_TOKEN` | starts GitHub workflows |
| `ACTION_LOOP=off` | stops this copy of the backend following requests |

## Data

`service_actions` holds what is allowed, `action_requests` every request with its test run,
decision, result and follow-up, and `runbooks.actions` what a runbook recommends. Only the
backend can read or write the first two. Changes to what is allowed are in Settings ›
History.
