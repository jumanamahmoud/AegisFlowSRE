# Evidence for the AI analysis (module 9, FR-10)

When an incident is analysed, AegisFlow gathers **recent deploys**, **metrics** and
**error log lines** for the alerting service, tags each item `E1`, `E2`… and gives
them to the AI analysis, which must cite the tag after every statement the item
supports. On the incident page the tags link to the **Evidence** tab, so a
responder can check each claim.

## What is gathered, and when

| Source | What | When |
|---|---|---|
| Deploys | Deploys to the service and the services it depends on, from 6 hours before the incident opened until now | Every incident, AI or not |
| Metrics (Prometheus) | Each metric an hour before the incident opened, when it opened, and now if it is still open 5+ minutes later | Only when the AI analysis runs |
| Logs (Loki) | Up to 500 of the newest matching lines from 30 minutes before it opened until now. Lines that differ only in numbers and ids are counted together; up to 8 kinds are kept, errors first | Only when the AI analysis runs |

On the tab, each metric's newest number is highlighted, with the older ones under it.
"Originally" is the value an hour before the incident opened. The line under it comes from
Prometheus too: from an hour before the incident opened until it was gathered (6 hours after
opening at most), with the opening and the deploys marked. Evidence gathered before 24 December
2026 has no line; **Gather again** adds one.

Deploys are labelled with facts only: *Last deploy before it opened*, and *Cited by the AI*.
Neither says the deploy caused the incident.

A responder can press **Gather again** on the Evidence tab to look again now
(everything, even for a routine incident). The AI analysis isn't rerun: it keeps
citing what it was given, and the card can switch between the two.

Rules:

- **Evidence never reaches Jev.** It is gathered after the quick triage, so
  triage results and calibration stay as they were.
- **Never blocks the analysis.** All sources together get 5 seconds
  (`AEGIS_EVIDENCE_TIMEOUT_S`). A source that is missing, failing or slow is
  skipped and named on the card and in the prompt ("Unknown: …").
- **Untrusted text.** Log lines and deploy descriptions are cleaned like alert
  text (secrets redacted, instruction-like text and block tags neutralised),
  shortened, and put in an `<untrusted_evidence>` block the AI is told never
  to follow.
- Saved per gathering in `incident_evidence` (with the analysis id, or who
  gathered it again), and recorded on the timeline as *Evidence gathered*.

## Real evidence only

A source that isn't connected adds nothing: the card
says how to set it up, and the AI is told it is *unknown*. What was looked for and
not found is listed separately ("Checked, nothing found"), and the AI may not use
an unknown to rule a cause in or out.

Deploys are only known if something reports them. Until the first deploy of a
service is reported, the card says recent changes are unknown instead of "no
deploys".

## Setting up

### 1. Apply the migration

`supabase/migrations/20261222000000_phase9_evidence.sql` adds the `deployments`
and `incident_evidence` tables. Until it is applied, analyses still work, but
nothing is saved and the Evidence card shows an error.

### 2. Say what to look up for each service (system profile)

Each service in the profile can have an `evidence` block. Addresses and tokens
never go in the profile; only what to ask for:

```yaml
services:
  - id: payment-service
    evidence:
      repo: shopfast/payment-service          # GitHub deploys of this repo count for this service
      metrics:                                # at most 5; PromQL
        - name: Error rate
          query: 'sum(rate(http_requests_total{service="payment-service",code=~"5.."}[5m])) / sum(rate(http_requests_total{service="payment-service"}[5m]))'
          unit: ratio                         # percent, ratio, ms, s, per_second or count
      logs: '{service="payment-service"} |~ "ERROR|WARN"'   # LogQL
```

`samples/profiles/shopfast.yaml` has examples for checkout-service and
payment-service. The blocks are read from the profile the service map was last
loaded from (Triage setup › System profile: upload it and choose to load it into the
service map). Settings › Evidence
sources lists what each service looks up.

### 3. Connect the sources (backend/.env)

```
PROMETHEUS_URL=http://localhost:9090
PROMETHEUS_TOKEN=            # if Prometheus needs a bearer token
LOKI_URL=http://localhost:3100
LOKI_TOKEN=
LOKI_ORG_ID=                 # multi-tenant Loki only
```

Restart the backend, then use **Test** in Settings › Evidence sources.

### 4. Send deploys

**From a deploy script or CI**: `POST /deployments` with an API key made for
*any source* (Admin › API keys; keys tied to one alert tool are refused):

```
curl -X POST http://localhost:8000/deployments \
  -H "Authorization: Bearer $AEGIS_API_KEY" -H "Content-Type: application/json" \
  -d '{"service_id":"payment-service","version":"v2.4.1","commit":"abc1234",
       "description":"Raise pool size","deployed_by":"ci","environment":"production",
       "url":"https://ci.example.com/runs/1","id":"run-1"}'
```

Only `service_id` is required; `deployed_at` defaults to now. Send your own
`id` so a retry isn't stored twice (the answer is then 200 with
`"duplicate": true` instead of 201).

To try it by hand: `python -m scripts.send_deployments --service payment-service`
reports one deploy. The demo service below reports its own.

**From GitHub**: add a webhook to the repository with payload URL
`https://<your backend>/deployments/github`, content type `application/json`,
a secret, and only the *Deployment statuses* event. Put the same secret in
`GITHUB_WEBHOOK_SECRET`. Successful deploys are stored for every service whose
`evidence.repo` names the repository, or for `payload.service` if the
deployment was created with one (useful for monorepos). Other states and
events are ignored. The backend must be reachable from GitHub.

## Trying it with the demo service

`monitoring/fake_payment_service.py` is a small running payment-service: requests
really wait for a pool of 20 database connections. Pressing Enter releases a
version that holds connections too long, so the pool fills up, requests fail, and
the metrics, log lines and deploy all come from what it actually did.

```
docker run -d --name prometheus -p 127.0.0.1:9090:9090 -v "<project>/monitoring/prometheus.yml:/etc/prometheus/prometheus.yml" prom/prometheus
docker run -d --name loki -p 127.0.0.1:3100:3100 grafana/loki
python monitoring/fake_payment_service.py
```

Set `PROMETHEUS_URL` and `LOKI_URL` in backend/.env. For deploys, set
`AEGIS_API_KEY` (a key for any source) in the terminal the service runs in. Let it
run healthy for over an hour first: metrics are compared with an hour earlier.

## Not yet

- CloudWatch Logs (needs AWS request signing); Loki is the log source for now.
- Metrics for the services a service depends on (deploys cover them already).
- Evidence quality isn't measured yet: whether citations make analyses more
  accurate needs real incidents.
