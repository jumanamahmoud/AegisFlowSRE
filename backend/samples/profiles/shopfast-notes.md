# ShopFast: notes from the platform team

Example notes file to go with `shopfast.yaml` (docs/tailored-triage.md). It
holds what a YAML profile has no fields for: how the pieces really fit
together, how we judge impact, and what past incidents taught us. It was
written without copying the calibration alerts, so it doesn't contain the
answers to the test.

## How the pieces fit together

- **Card payments** go through Stripe. payment-service retries a failed
  charge up to 3 times, so a partial error rate at Stripe is often invisible
  to customers at first. Once retries run out, customers see declined
  payments.
- **Orders** are stored in orders-db (PostgreSQL), which order-service owns.
  The "My orders" and order-tracking pages read from a read replica of
  orders-db, so when the replica falls behind, customers see an old order
  status and contact support.
- **Sessions and baskets** live in redis-cache. If it evicts keys or loses
  data, customers are logged out and their baskets are emptied.
- **Confirmation emails** go out through SendGrid. Customers who don't get a
  confirmation often order again, which leads to duplicate orders and
  refunds.
- **fraud-service** retrains its model every night. Until a new model is
  ready it keeps using the previous one, which is fine for a day or two.

## How we judge impact

- If customers can **see** the problem (wrong or old order status, missing
  confirmations, being logged out, declined payments), we treat it as at
  least High, even when payments still work. Customer-visible problems that
  last more than a few minutes turn into support tickets and lost trust.
- Problems only engineers can see (log disk usage, backup timing, slow
  internal jobs, certificates that expire in weeks) are Low, unless they will
  become customer-facing within a day.
- Anything that stops payments or checkout for most customers is Critical.
- A vague alert that doesn't say what is broken is **unknown** until someone
  looks. Don't guess a category from the service name alone.

## Past incidents and what we learned

- **Black Friday 2025:** api-gateway rate limiting blocked about 8% of real
  customers for 40 minutes. We rated it Moderate and didn't page anyone. In
  hindsight it was High: customers couldn't buy.
- **March 2026:** a payment-db failover took 4 minutes, and every payment
  failed during it. Critical, and correctly paged.
- **June 2026:** a checkout-service release broke discount codes, so orders
  went through at full price. Payments worked, but refunding every affected
  order made it High.
- **August 2026:** a SendGrid outage held back confirmations for 2 hours.
  Nobody escalated because "emails can wait", and support handled about 300
  "did my order go through?" tickets plus 40 duplicate orders. Now, when
  confirmations are delayed for more than about 15 minutes, a person looks
  at it during business hours.
