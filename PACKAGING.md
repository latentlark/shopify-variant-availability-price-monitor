# Packaging

This file is for the parent who already has a sanctioned Apify deploy path. Nothing in this repository publishes an Actor, opens a pull request, or names a public repository.

## Run locally

```bash
npm ci
npm test
node scripts/live-smoke.js
```

`npm test` is offline. `node scripts/live-smoke.js` performs capped public GETs against three Shopify theme demos and writes `evidence/live-smoke.json`. Do not point it at other hosts.

`npm start` reads `storage/key_value_stores/default/INPUT.json`. A real demo input is `examples/official-theme-demo.input.json`.

## What the parent configures in Apify Console

The price is not in `actor.json`. Apify applies pay-per-event from the Console.

- Pricing model: pay per event
- No start event and no actor-start fee
- One event: `successful-product-check`
- Title: Successful product check
- Description: One charge after a unique product's selected variants are classified from the public Ajax product document. Not charged when the check is blocked, failed, truncated, or otherwise unverifiable. Up to 20 selected variants are included.
- Proposed price: $0.005
- Memory: 256 MB. `actor.json` sets default, minimum, and maximum to 256. A run-level override is a platform control; the intended test uses 256 MB.
- Do not enable a proxy.
- Build from `Dockerfile` (`apify/actor-node:22-slim`). Dependencies are pinned in `package.json` and `package-lock.json` (`apify@3.7.2` only).

The Actor calls `assertChargeEventConfigured` before any storefront request. If `successful-product-check` is missing from pay-per-event pricing, the run exits and `Actor.charge` is not called. The SDK method used after that check is `Actor.charge({ eventName, count: 1 })`. Its documented result fields are `chargedCount` and `eventChargeLimitReached`.

The event means an availability classification of every selected variant on one product. It is not a confirmed price check. Currency was unknown on all 30 live theme-demo products. Proposed price remains $0.005. Economics are unmeasured.

State is append-only `SNAPSHOT_{runId}` records. Do not expect a lease. Overlapping runs can duplicate an availability event; they do not rewrite an older snapshot.

## Suggested listing text

See the README section "Store listing suggestions". Do not publish from this package.

## Source archive

The archive used for the parent's deploy contains this project without `.git`, `node_modules`, `storage`, or secrets. The checksum in the handoff report is the checksum of that archive. Rebuild it from a clean tree with:

```bash
tar -czf shopify-variant-monitor-src.tar.gz \
  --exclude .git \
  --exclude node_modules \
  --exclude storage \
  --exclude uploads \
  --exclude agent-tools \
  --exclude '*.tar.gz' \
  .
sha256sum shopify-variant-monitor-src.tar.gz
```

## Not done here

- No `apify push`, build, run, or Store publish
- No token, proxy password, or other credential
- No purchase, paid API, notification, or outreach
- No platform cost or margin measurement
- Docker image was not built in this environment; the Dockerfile follows Apify's Node 22 slim image and installs only the locked production dependency

## Release-gate reading

| Gate | Result in this package |
| --- | --- |
| Real demo input, not a `.example` host | Dawn theme demo product and variant, observed live |
| 30 products across 3 public demo stores | 30/30 classified on Dawn, Refresh, and Sense theme demos |
| False sold-out separation | Covered by fixture tests; live Thelma variant `available: false` reported as `out_of_stock`, with currency unknown |
| Baseline kept on errors | Fixture tests; live demo write succeeded only for the follow-up one-product run |
| Caps | 5, 20, 12, 60s, 256 MB, 250-variant response cap |
| Platform smoke under $0.05 | Not run. No Apify credit was used. |
| Publish | Not done |
