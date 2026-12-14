# Alert intake (Week 3: FR-1 to FR-4)

Monitoring tools send alerts to AegisFlow over webhooks. Every alert is
converted to one common format, stored, checked against maintenance windows
and open incidents, and then either opens a new incident (which is analysed
automatically) or is attached to an existing one.

```
tool ──► POST /alerts/webhooks/{source}   (API key)
           │
           ├─ store the alert (public.alerts)          nothing is lost, even on a crash
           ├─ service in a maintenance window?  ──►   suppressed: recorded, no incident, nobody notified
           ├─ same fingerprint as an active incident? ► deduplicated: attached to that incident
           └─ otherwise ──► new incident ──► analysis queued
```

| Disposition    | Meaning |
|----------------|---------|
| `created`      | Opened a new incident |
| `deduplicated` | A repeat of an alert whose incident is still open or mitigating |
| `grouped`      | Phase 4: a different alert, for the same service or one that shares a dependency with a recent incident's service, joined that incident. See [smart-triage.md](smart-triage.md) |
| `suppressed`   | The service was in a maintenance window |
| `resolved`     | The tool reported recovery. This is noted on the incident's timeline, but the status is **not** changed (people resolve incidents) |
| `ignored`      | Information only (e.g. CloudWatch `INSUFFICIENT_DATA`), or a recovery with no open incident |
| `received`     | Stored but not processed yet. It is picked up again automatically on the next start |

**Duplicate detection.** Each alert gets a *fingerprint* from what identifies
it at the source:

| Source | Fingerprint from |
|---|---|
| Alertmanager, Grafana | the alert's `fingerprint`, or its full label set |
| Datadog | monitor id plus group (`aggregate`) |
| CloudWatch | the alarm ARN |
| Manual | service plus title, or an explicit `fingerprint` |

A database unique index allows only one active incident per fingerprint, so
even simultaneous retries open just one incident. When an incident is
resolved, the same alert can open a new incident again.

**Which service?** AegisFlow reads the `service` label, tag or dimension
(falling back to `service_name`, `app`, `job`, …). Use the same id as in the
service map, e.g. `service=payment-service`.

## 1. Apply the migration

Paste `supabase/migrations/20261124000000_week3_alert_intake.sql` into
Supabase → SQL Editor → Run (or run `supabase db push`).

## 2. Create an API key per tool (administrator)

**In the dashboard:** open **Admin → Monitoring-tool keys**, give the key a
name, pick the tool (or "Any tool") and press **Create key**. The key is shown
once, with the address to send alerts to and how that tool passes the key.
Keys can be revoked from the same list. The same page sets people's roles
(FR-47). Through the API:

```http
POST /admin/api-keys
Authorization: Bearer <your login token>
Content-Type: application/json

{"name": "prometheus-prod", "source": "alertmanager"}
```

The response contains `key` (`afk_...`). **It is shown only once.** Put it
straight into the tool's settings. Leave `source` out for a key that may post
to every webhook. List keys with `GET /admin/api-keys` and revoke one with
`POST /admin/api-keys/{id}/revoke` (takes effect immediately).

Tools can send the key in any of three ways:
- `Authorization: Bearer afk_...`
- `X-API-Key: afk_...`
- HTTP basic auth with the key as the password

## 3. Point each tool at AegisFlow

Replace `https://aegisflow.example.com` with your backend's address.

### Prometheus Alertmanager

```yaml
receivers:
  - name: aegisflow
    webhook_configs:
      - url: https://aegisflow.example.com/alerts/webhooks/alertmanager
        send_resolved: true
        http_config:
          authorization:
            type: Bearer
            credentials: afk_...
```

**One alert on its own.** Scripts and some tools post a single alert with no
`alerts` list. `/alerts/webhooks/alertmanager` (and `/grafana`) accept that
shape too:

```json
{
  "alertname": "CheckoutHttp5xxRateHigh",
  "status": "firing",
  "startsAt": "2026-12-08T05:12:00Z",
  "labels": {"service": "checkout-api", "env": "prod", "severity": "page", "team": "checkout-core"},
  "annotations": {
    "summary": "checkout-api 5xx error rate is 8.4% (threshold > 2% for 5m)",
    "runbook_url": "https://runbooks.internal/checkout-5xx",
    "dashboard_url": "https://grafana.internal/d/checkout-overview"
  }
}
```

The service comes from `labels.service` (or `service_id`, `app`, `job`, ...),
the title from `alertname`, the description from `summary`/`description`, and
the reported severity from `labels.severity`. With no `generatorURL`, the
alert's link is the first of `runbook_url`, `runbook`, `dashboard_url`,
`dashboard`, `panel_url`. Labels identify the alert, so the same body sent
again is a repeat, and `"status": "resolved"` resolves it. A body with neither
an `alerts` list nor `labels` is rejected with 422.

### Grafana (unified alerting)

Alerting → Contact points → New → **Webhook**:
- URL: `https://aegisflow.example.com/alerts/webhooks/grafana`
- HTTP method: `POST`
- Optional settings → Authorization header: scheme `Bearer`, credentials `afk_...`

Add a `service` label to your alert rules.

### Datadog

Integrations → Webhooks → New:
- URL: `https://aegisflow.example.com/alerts/webhooks/datadog`
- Custom headers: `{"X-API-Key": "afk_..."}`
- Payload:

```json
{
  "id": "$ID",
  "alert_id": "$ALERT_ID",
  "title": "$EVENT_TITLE",
  "message": "$EVENT_MSG",
  "transition": "$ALERT_TRANSITION",
  "priority": "$ALERT_PRIORITY",
  "alert_type": "$ALERT_TYPE",
  "tags": "$TAGS",
  "aggregate": "$AGGREG_KEY",
  "hostname": "$HOSTNAME",
  "link": "$LINK",
  "date": "$DATE"
}
```

Then mention `@webhook-<name>` in your monitors and tag them with `service:<id>`.

### AWS CloudWatch

**Option A: SNS (simplest).** Create an HTTPS subscription on the alarm's SNS
topic, with the key as the basic-auth password in the URL:

```
https://aegisflow:afk_...@aegisflow.example.com/alerts/webhooks/cloudwatch
```

AegisFlow confirms the subscription automatically. It only ever follows
genuine `https://sns.<region>.amazonaws.com` confirmation links.

**Option B: EventBridge.** Create a rule for `CloudWatch Alarm State Change`
with an API destination that posts to the same URL, using an
`X-API-Key: afk_...` header.

Give the alarm's metric a `service` dimension, or AegisFlow uses the first
dimension's value (e.g. the ECS service or queue name).

## Tickets: problems people report (FR-2)

Alerts come from monitoring tools; **tickets** come from people, for problems
no tool caught (a customer complaint, something seen by hand). The dashboard's
**Alerts & tickets** page (`/alerts`) is the one list of work; it replaced the
separate Incidents list (`/incidents` redirects there, and each incident keeps
its own page at `/incidents/<id>`).

- **One row per incident**, marked by what opened it: a **Type** badge with a
  bell and the tool's name for an alert ("Alert · Alertmanager"), a person and
  "Ticket" for a ticket, or "API" for an incident made directly through the
  API (these have no alert behind them). Ticket rows have a violet stripe on
  their left edge.
- Every row has the incident's **severity**, **status** and **assigned to**
  (changeable from the list by responders) and when it was **opened** and
  **closed**.
- Repeats and related reports join the row instead of adding rows. The row
  says what came in ("Show 3 alerts · 1 ticket") and expands to list each one:
  who raised it (the tool and its API key, or the person) and when, what it led
  to, the tool's own severity or the filer's estimate, and for an alert up to
  four labels (e.g. `env=prod`) and its runbook or tool link.
- Tabs **All / Alerts / Tickets** with counts, by what opened the incident
  (the Alerts tab includes incidents made through the API); the tab is in the
  address (`/alerts?type=ticket`), and the old `/tickets` page opens that tab.
- Filters: name search, status, service, severity, and opened from/to.

Responders file a ticket with **File a ticket** (`/tickets/new`; the old
`/alerts/new` address redirects there).

A ticket is stored as an alert with source `manual`. Through the API:

```http
POST /alerts
Authorization: Bearer <login token>

{"service_id": "payment-service", "title": "Card payments failing", "description": "...", "severity": "high"}
```

The same rules apply: repeats attach to the open incident, and maintenance
windows are respected. A ticket only joins an incident on the same service
(see docs/smart-triage.md).

## Maintenance windows (FR-4)

**In the dashboard:** the **Maintenance** page lists current and upcoming
windows for everyone; responders can plan one (service, start, end, reason)
and end or cancel it early (FR-46). Through the API:

```http
POST /maintenance-windows        (responder)
{"service_id": "payment-service", "starts_at": "2026-11-24T22:00:00Z", "ends_at": "2026-11-24T23:30:00Z", "reason": "DB upgrade"}

GET  /maintenance-windows                 current and upcoming windows
POST /maintenance-windows/{id}/cancel     end a window early
```

`starts_at` defaults to now. A window can last at most 14 days, and times
must include a timezone.

## Browsing alerts

- `GET /alerts?source=&disposition=&service_id=&incident_id=&limit=` lists recent alerts.
  `?kind=ticket` lists tickets and `?kind=alert` alerts from tools; add
  `with_incident=true` to get each one's incident (status, severity, category,
  needs review). `GET /alerts/counts` returns `{"alert": n, "ticket": n}`.
  Migration `20261209000000_alerts_by_source.sql` indexes alerts by source.
- `GET /incidents/?origin=ticket` lists incidents opened by a ticket;
  `origin=alert` lists the rest (monitoring tools and incidents made through the API).
  `with_intake=true` adds `intake: {"alerts": n, "tickets": n}`, how many fed
  each incident. `GET /incidents/origins` returns `{"alert": n, "ticket": n}`.
- `GET /alerts/{id}` returns one alert, with the original payload.

## Checking it works

- Automated: `python -m pytest tests/test_alert_endpoints.py -k DoneWhen`
- Live. Start the backend in one terminal (`cd backend`, then `uvicorn main:app --port 8000`).
  Then, in a second terminal, also from `backend/`:

  ```powershell
  python -m scripts.create_api_key local-test   # prints a $env:AEGIS_API_KEY = "afk_..." line: paste and run it
  python -m scripts.send_test_alerts
  ```

  `create_api_key` is a development shortcut that uses the secret key in
  `.env`. In production, use `POST /admin/api-keys`.

  This sends each source's sample (in `backend/samples/webhooks/`) twice and
  checks that each opens exactly one incident.
- Live database rules: `$env:AEGIS_RUN_INTEGRATION=1; python -m pytest tests/test_integration_intake.py -v`
