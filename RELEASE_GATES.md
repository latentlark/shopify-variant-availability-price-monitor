# Release gates — changes since the 8 November 2026 handoff

This is still not a release. No Apify build, run, or publish was done. No platform credit was spent. The parent still has to review this before any platform mutation.

## What changed

| Area | Prior handoff | This update |
| --- | --- | --- |
| npm audit | 8 findings (5 high, 3 moderate), not assessed | High findings removed by pinning `basic-ftp@6.2.6`. 3 moderate findings remain, one underlying advisory, not reachable from this Actor's calls |
| Baseline | Mutable key plus a lease that was not a transaction | Append-only `SNAPSHOT_{runId}`. Old keys are not written again. No lease |
| Currency billing | A definitive availability check could be described as a product check while currency was unknown | Availability-only success. Unknown currency does not emit a price change. Confirmed price-check billing is a blocker |
| Missing PPE event | The run continued and recorded `pricing_not_configured` or `not_on_platform` with `charged: false` | The process exits before the first storefront request and does not call `Actor.charge` |
| Tests | 54 passing | 58 passing, including overlapping-run and billing-configuration cases |
| Rule version | 1.0.0 | 1.1.0. Old `VARIANT_BASELINE` keys are not read |

## 1. Advisories

`npm audit` after the override: 0 high, 3 moderate, 0 critical.

The original 8 rows were two advisories repeated through parent packages.

### Fixed: CVE-2026-102990

- Advisory: GHSA-c475-qrg2-pj4r
- Package: `basic-ftp` before 6.2.1
- Installed path was `apify@3.7.2` → `apify-client@2.25.0` → `proxy-agent@6.5.0` → `pac-proxy-agent@7.2.0` → `get-uri@6.0.5` → `basic-ftp@5.3.1`
- The same issue was what npm counted as high on `basic-ftp`, `get-uri`, `pac-proxy-agent`, `proxy-agent`, and `apify-client`
- Effect: `Client.list()` can spend quadratic CPU on a malicious FTP directory listing
- Reachability: this Actor never requests FTP and rejects proxy configuration. `basic-ftp` is loaded only if the Apify client constructs `ProxyAgent` for its own HTTP keep-alive. `Client.list()` runs only for an `ftp:` URI inside `get-uri`
- Change: `package.json` `overrides.basic-ftp` is exactly `6.2.6` (patched line is 6.2.1+). `get-uri` still loads. `npm ls` shows `basic-ftp@6.2.6 overridden`
- Residual: `get-uri` declares `basic-ftp@^5`, so the override is outside that range. The FTP helper still exports `ftp` and `Client` exists. This Actor does not call it. No high audit finding remains

### Not force-upgraded: CVE-2026-118764

- Advisory: GHSA-g3hv-75wg-m249
- Package: `minimatch` `>=7.0.0 <11.0.1`
- Path: `apify@3.7.2` → `@crawlee/core@3.18.2` → `minimatch@9.0.9`
- npm also attaches that finding to `@crawlee/core` and `apify`. Those three rows are the remaining moderate count
- Effect: an attacker-controlled glob can amplify work while minimatch compiles it
- Reachability: Crawlee calls minimatch from enqueue-links and sitemap glob filters. This Actor does not call those functions and does not pass user text to minimatch. Importing `apify` loads Crawlee, which is why the package is in the tree
- Why it was not overridden: there is no patched 9.x release. The fix is minimatch 11.0.1+, and `@crawlee/core@3.18.2` depends on `minimatch@^9`. npm's suggested "fix" is downgrading `apify` to 3.1.2, which does not patch minimatch. A blind major override was not applied
- Residual: low for this Actor because no untrusted glob is compiled. The package remains in the image. Revisit if a future Crawlee release accepts minimatch 11

`npm test` after the override: 58 tests, 0 failures.

## 2. Baseline

Runs append `SNAPSHOT_{runId}` and refuse to set that key when it already exists. A task uses the named store `shopify-variant-snapshots-{taskId}`. History is every complete snapshot with an earlier `startedAt` and the same scope. Folding rules:

- `kind: "definitive"` updates availability only for `in_stock`, `out_of_stock` with `observedAvailable: false`, or `removed`
- `kind: "pending_absence"` with `absenceStep: 1` records one miss and does not change the last definitive availability
- `kind: "non_definitive"` clears a pending miss and does not change availability or price
- Two step-1 misses do not become `removed` or `out_of_stock`

`previousSnapshot` is an explicit extra snapshot. A different scope is ignored. Locale is part of the variant key. Price events require the same observed currency on both sides.

Limitations that remain true: overlapping runs can each emit `availability_changed` for the same observation. A run that starts before the other finishes will not see that other snapshot. More than 50 stored snapshots makes store history untrusted; an explicit `previousSnapshot` can still be used. This is not a transaction and is not described as one.

Adversarial tests cover a non-definitive `out_of_stock` label, two first misses, scope and locale separation, refusal to overwrite an existing key, refusal to store a sellout without `available: false`, and two overlapping monitor runs sharing one last-write-wins store.

## 3. Currency and charges

No robots-permitted documented currency source was added. `GET /{locale}/cart.js` is the Ajax field the product docs point at, and the three theme demos disallow it. Product JSON from the 30/30 probe had no currency field. Cookies and locale are not treated as currency.

Billing rule now:

- Charge `successful-product-check` once only when every selected variant on that product is `in_stock`, `out_of_stock`, `variant_not_found`, or `removed`
- Any unknown, blocked, truncated, rate-limited, unsupported, or HTTP-failed variant makes that product free, including the variants that were classified
- `chargeScope: "availability_only"` when currency is not observed
- `price_changed` is not emitted unless both currencies were observed and equal
- Proposed price stays $0.005. It was not measured. Confirmed price-check monetization stays blocked until a permitted currency source exists

The Dawn demo was fetched again at `2026-11-09T18:11:52.102Z` (robots plus `/products/thelma-sandal.js`, 2 requests). Variant `39576998346841` (`Black / 35`) was still `out_of_stock`, `priceMinor` 38500, currency unknown, `chargeScope` `availability_only`, `charged` false because this was not the platform entrypoint. `baselineWrite` was `appended`. The 30-product probe was not repeated.

## 4. Missing event configuration

`assertChargeEventConfigured` runs in `src/main.js` after `Actor.init` and before input processing and fetches. It requires `isPayPerEvent === true` and a finite non-negative `perEventPrices['successful-product-check']`. Otherwise it throws, writes a fatal `OUTPUT`, and exits 1. It does not check that the configured number is 0.005.

## Commands

```text
npm test
```

58 passed, 0 failed.

```text
npm audit
```

3 moderate, 0 high. All three are CVE-2026-118764 via minimatch 9.0.9.

```text
npm ls basic-ftp minimatch --all
```

`basic-ftp@6.2.6 overridden`. `minimatch@9.0.9` under `@crawlee/core@3.18.2`.

Docker was not installed, so the image was not built. No Apify command was run.

## Still unresolved before release

- No platform build or the one allowed example run. Do that only after this review, with the existing credit and a cap at or under $0.05
- Confirmed price monitoring is not a billable success on the tested demos
- minimatch 9.0.9 remains in the Apify SDK tree, unused by this Actor's call path
- Duplicate availability events are possible when two runs overlap
- The first run on the new snapshot format will not inherit the old mutable baseline
