# ShopFast Commerce Platform — System Context & Operational Notes

## 1. Platform Overview
ShopFast Commerce Platform is an online retail and checkout system handling customer browsing, session authentication, cart reservation, payment authorisation, fraud screening, and order notifications. Customer traffic is steady across daily operations with pronounced surges during promotional campaigns, flash sales, and evening checkout windows (`18:00–22:00 MYT`).

Core revenue and customer-trust paths run through `checkout-api`, `payment-service`, and `fraud-service`, supported by `inventory-service` and `auth-service`, while `notification-worker` runs asynchronously behind checkout completion.

---

## 2. Service Architecture & Criticality Tiers

### Critical Tier (`tier: critical`)
* **`checkout-api`**
  * **Purpose:** Coordinates cart validation, temporary inventory holds, session verification, and payment submission.
  * **Upstream & Downstream Dependencies:** Calls `payment-service`, `inventory-service`, and `auth-service` over HTTP.
  * **Failure Modes & Impact:** Slow responses or `504` timeouts from `payment-service` directly stall customer checkout completion. Duplicate order retries during high concurrency can amplify load if idempotency guards experience pressure.
* **`payment-service`**
  * **Purpose:** Authorises customer card payments and captures settled transaction charges.
  * **Upstream & Downstream Dependencies:** Calls `fraud-service` (HTTP) and connects to `payment-db` (external database over TCP), plus external acquiring banks.
  * **Failure Modes & Impact:** Card authorisation timeouts, `502`/`504` errors from upstream payment processors, or `payment-db` connection pool exhaustion immediately block revenue capture and cause visible checkout failures.
* **`fraud-service`**
  * **Purpose:** Scores card transactions in real time to flag or block high-risk or fraudulent orders.
  * **Upstream & Downstream Dependencies:** Queries `risk-model-api` (external HTTPS API) and `redis-cache` (external TCP cache).
  * **Failure Modes & Impact:** If `fraud-service` fails open during an inference timeout or `risk-model-api` outage, risky transactions may slip through unscreened; conversely, stale velocity state in `redis-cache` can cause elevated false-positive declines.

### Standard Tier (`tier: standard`)
* **`inventory-service`**
  * **Purpose:** Tracks SKU stock availability and manages short-lived inventory reservations during checkout.
  * **Upstream & Downstream Dependencies:** Connects to `inventory-db` (external database over TCP).
  * **Failure Modes & Impact:** Row-level lock contention on hot SKUs during flash sales slows reservation acquisition, and delayed reservation expiry cleanup can temporarily over-reserve stock.
* **`auth-service`**
  * **Purpose:** Issues and validates customer session tokens and client authentication credentials.
  * **Upstream & Downstream Dependencies:** Connects to `redis-cache` (external TCP cache) for session/token state.
  * **Failure Modes & Impact:** Token validation latency spikes during login bursts slow down authenticated requests, while anomalous token replay or brute-force login waves indicate potential security abuse.

### Low Tier (`tier: low`)
* **`notification-worker`**
  * **Purpose:** Sends asynchronous order confirmation emails and SMS receipts after checkout completes.
  * **Upstream & Downstream Dependencies:** Connects to `email-provider` (external HTTPS API).
  * **Failure Modes & Impact:** Queue backlogs during campaign bursts or third-party SMTP rate limits delay receipts, but customers who have already completed checkout are generally not blocked from placing orders.

---

## 3. Cascading Failure Patterns & Blast Radius
* **Payment & Database Bottlenecks:** Exhaustion of `payment-db` connections or high latency in `payment-service` frequently surfaces downstream as elevated latency and `504` errors in `checkout-api`. When grouping alerts, check whether `checkout-api` symptoms coincide with `payment-service` or `payment-db` degradation.
* **Fraud Model Degradation:** Timeouts or `5xx` responses from `risk-model-api` can push `fraud-service` into fallback/fail-open behavior or slow authorisation pipelines. Distinguish between pure dependency degradation (`dependency`), model/service errors (`application`), and suspicious account/auth activity (`security`).
* **Database Lock Contention:** High-concurrency inventory updates on popular SKUs can trigger lock waits or deadlocks on `inventory-db`, slowing `inventory-service` and `checkout-api` even when CPU utilisation looks moderate.
* **Non-Blocking Async Lag:** A growing `notification-worker` backlog is usually lower urgency than checkout or payment outages unless queues grow unbounded or mask broader infrastructure/network issues.

---

## 4. Triage & Escalation Guidance
* **High-Urgency / Escalation Signals:** Treat payment authorisation failures or timeouts, `payment-db` or `inventory-db` connection/lock saturation, `fraud-service` fail-open events, and `checkout-api` checkout stalls as high-priority signals requiring prompt attention.
* **Security vs. Operational Signals:** Reserve `security` for authentication bypass attempts, token anomalies, brute-force login spikes, or unauthorized access indicators; treat routine timeouts, pool exhaustion, or third-party HTTP errors as `application`, `database`, or `dependency` unless security compromise is indicated.
* **Ambiguous or Partial Alerts:** When telemetry is incomplete, lacks error context, or has unclear impact (`unknown` or low-confidence signals), route to human review rather than guessing with high confidence.

---

## 5. Operational & Environment Notes
* **Peak Windows:** Expect heightened concurrency and tighter latency sensitivity during evening traffic peaks (`18:00–22:00 MYT`) and promotional events.
* **Safe Hygiene:** Keep operational notes focused on architecture, dependencies, and failure behavior—avoid embedding secrets, credentials, tokens, or raw customer PII in uploaded context files.