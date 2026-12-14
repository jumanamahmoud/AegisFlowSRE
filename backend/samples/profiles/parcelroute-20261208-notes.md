# ParcelRoute – how the platform fits together

## The day in short

1. **05:00–07:00 planning.** route-planner builds every driver's route from the day's parcels, using
   maps-provider for travel times. dispatch-service then assigns parcels to drivers and pushes each
   driver's stop list to the courier app.
2. **07:00–19:00 delivery.** Drivers scan each parcel at pickup and drop-off. Scans go through scan-queue
   to tracking-api, which recipients and merchants use to see where a parcel is.
3. **13:00–16:00 merchant labels.** Merchants print labels in label-service, which books the afternoon
   pickup with our partner carriers through carrier-gateway.
4. **Overnight.** billing-worker builds merchant invoices and sends payment reminders through
   invoice-mailer. proof-uploader keeps copying delivery photos and signatures into photo-store all day.

## What hurts most

- A driver without a stop list can't deliver anything. If dispatch is down at 06:30 the whole day slips;
  late in the afternoon the same outage matters much less.
- Recipients who can't track a parcel call support. A tracking outage in the evening (most lookups happen
  18:00–21:00) doubles the call queue within half an hour.
- Driver accounts are worth stealing: a signed-in driver can collect parcels. driver-auth decides which
  parcels a driver may collect, so any sign of account takeover is treated as an incident at once.
- Invoices and photos can be a day late without anyone outside noticing.

## Runbook notes

- **Stale stop lists:** check dispatch-db replica lag first. Drivers see yesterday's stops when the replica
  is more than a few minutes behind.
- **Statuses not updating:** look at scan-queue depth; a stuck consumer in tracking-api is the usual cause.
- **Maps rate limits:** route-planner falls back to straight-line estimates, which are worse but usable.
- **Carrier 502s:** carrier-gateway is run by the carriers; retry later and tell merchants pickups may be
  late.

## Past incidents

- **2026-03 dispatch release:** a release broke the stop-list push for a third of drivers for 40 minutes
  at 06:15. About 4,000 parcels went out a day late.
- **2026-06 credential stuffing:** leaked passwords were tried against driver accounts; three accounts
  were taken over and two parcels were collected by someone else before sign-in was locked down.
- **2026-09 photo backlog:** photo-store timeouts left photos queued on phones for a day. Nothing was lost.
