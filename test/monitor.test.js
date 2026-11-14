import assert from 'node:assert/strict';
import test from 'node:test';
import { ROW_KEYS } from '../src/constants.js';
import { snapshotKey } from '../src/state.js';
import { FatalInputError } from '../src/errors.js';
import {
    ROBOTS_ALLOW_ALL,
    ROBOTS_NO_CART,
    clock,
    inputFor,
    jsonResponse,
    memoryStore,
    productDocument,
    run,
    scriptedSite,
    variant,
} from './harness.js';

const URL = 'https://demo.shop.test/products/coat';
const HOST = 'demo.shop.test';

function shop(product, extras = {}) {
    return scriptedSite({
        [`${HOST}/robots.txt`]: ROBOTS_NO_CART,
        [`${HOST}/products/coat.js`]: jsonResponse(product),
        ...extras,
    });
}

function coat(overrides = {}, variants = [variant({ id: 794864229, ...overrides })]) {
    return productDocument({ variants });
}

test('a selected variant stock change is recorded and a later 403 keeps the baseline', async () => {
    const store = memoryStore();
    const first = await run(inputFor(), {
        store,
        site: shop(coat({ available: true, price: 12900 })),
    });
    assert.equal(first.rows[0].availability, 'in_stock');
    assert.equal(first.rows[0].event, 'initial_observation');
    assert.equal(first.rows[0].priceMinor, 12900);
    assert.equal(first.rows[0].quantity, null);
    assert.equal(first.rows[0].charged, true);
    assert.equal(first.charges.length, 1);
    assert.equal(first.rows[0].countryEmulation, false);
    assert.equal(first.rows[0].currencyStatus, 'unknown');
    assert.equal(first.rows[0].chargeScope, 'availability_only');
    assert.equal(first.summary.billingDefinition.confirmedPriceCheck, false);
    const firstRecord = Object.values(snap(store, 'run-1').variants)[0];
    assert.equal(firstRecord.kind, 'definitive');
    assert.equal(firstRecord.availability, 'in_stock');

    const second = await run(inputFor(), {
        store,
        runId: 'run-2',
        clock: clock(Date.UTC(2026, 10, 8, 17, 0, 0)),
        site: shop(coat({ available: false, price: 12900, inventoryQuantity: 40 })),
    });
    assert.equal(second.rows[0].availability, 'out_of_stock');
    assert.equal(second.rows[0].previousAvailability, 'in_stock');
    assert.equal(second.rows[0].event, 'availability_changed');
    assert.equal(second.rows[0].quantity, null);
    assert.equal(Object.values(snap(store, 'run-2').variants)[0].availability, 'out_of_stock');
    assert.equal(Object.values(snap(store, 'run-1').variants)[0].availability, 'in_stock');

    const preserved = structuredClone(snap(store, 'run-2'));
    const blocked = await run(inputFor(), {
        store,
        runId: 'run-3',
        clock: clock(Date.UTC(2026, 10, 8, 18, 0, 0)),
        site: scriptedSite({
            [`${HOST}/robots.txt`]: ROBOTS_NO_CART,
            [`${HOST}/products/coat.js`]: { status: 403, headers: { 'content-type': 'text/html' }, body: 'no' },
        }),
    });
    assert.equal(blocked.rows[0].availability, 'blocked');
    assert.equal(blocked.rows[0].event, 'blocked');
    assert.equal(blocked.rows[0].previousAvailability, 'out_of_stock');
    assert.equal(blocked.rows[0].charged, false);
    assert.equal(blocked.charges.length, 0);
    assert.equal(blocked.rows[0].baselinePreserved, true);
    assert.equal(blocked.rows[0].charged, false);
    assert.deepEqual(snap(store, 'run-2'), preserved);
    assert.equal(Object.values(snap(store, 'run-3').variants)[0].kind, 'non_definitive');
    assert.notEqual(Object.values(snap(store, 'run-3').variants)[0].availability, 'out_of_stock');
});

test('404, HTML, and malformed JSON are not sold out and do not charge', async () => {
    const store = memoryStore();
    await run(inputFor(), { store, site: shop(coat()) });
    for (const [name, response] of [
        ['404', { status: 404, headers: { 'content-type': 'text/html' }, body: 'missing' }],
        ['html', { status: 200, headers: { 'content-type': 'text/html' }, body: '<html>password</html>' }],
        ['bad', { status: 200, headers: { 'content-type': 'text/javascript' }, body: '{not json' }],
    ]) {
        const preserved = structuredClone(snap(store, 'run-1'));
        const result = await run(inputFor(), {
            store,
            runId: `run-${name}`,
            clock: clock(Date.UTC(2026, 10, 8, 17, 0, 0)),
            site: scriptedSite({
                [`${HOST}/robots.txt`]: ROBOTS_NO_CART,
                [`${HOST}/products/coat.js`]: response,
            }),
        });
        assert.notEqual(result.rows[0].availability, 'out_of_stock', name);
        assert.equal(result.rows[0].charged, false, name);
        assert.deepEqual(snap(store, 'run-1'), preserved, name);
        assert.equal(Object.values(snap(store, `run-${name}`).variants)[0].kind, 'non_definitive', name);
    }
});

test('429 is rate limited when Retry-After exceeds the bound', async () => {
    const result = await run(inputFor(), {
        site: scriptedSite({
            [`${HOST}/robots.txt`]: ROBOTS_NO_CART,
            [`${HOST}/products/coat.js`]: { status: 429, headers: { 'retry-after': '30' }, body: '' },
        }),
    });
    assert.equal(result.rows[0].availability, 'rate_limited');
    assert.equal(result.rows[0].charged, false);
    assert.equal(result.calls.filter((call) => call.path === '/products/coat.js').length, 1);
});

test('a short 429 retries once and can still classify the variant', async () => {
    let productCalls = 0;
    const result = await run(inputFor(), {
        site: scriptedSite({
            [`${HOST}/robots.txt`]: ROBOTS_NO_CART,
            [`${HOST}/products/coat.js`]: () => {
                productCalls += 1;
                if (productCalls === 1) return { status: 429, headers: { 'retry-after': '1' }, body: '' };
                return jsonResponse(coat({ available: true }));
            },
        }),
    });
    assert.equal(result.rows[0].availability, 'in_stock');
    assert.equal(productCalls, 2);
    assert.ok(result.summary.requestsUsed >= 3);
});

test('a missing variant in a complete document is not out of stock and removal waits for two reads', async () => {
    const store = memoryStore();
    const absent = productDocument({ variants: [variant({ id: 1, title: 'Other' })] });
    const first = await run(inputFor(), { store, site: shop(absent) });
    assert.equal(first.rows[0].availability, 'variant_not_found');
    assert.notEqual(first.rows[0].availability, 'out_of_stock');
    assert.equal(first.rows[0].removalConfirmed, false);
    assert.equal(first.rows[0].charged, true);

    const failed = await run(inputFor(), {
        store,
        runId: 'run-2',
        clock: clock(Date.UTC(2026, 10, 8, 17, 0, 0)),
        site: scriptedSite({
            [`${HOST}/robots.txt`]: ROBOTS_NO_CART,
            [`${HOST}/products/coat.js`]: { status: 500, headers: {}, body: '' },
        }),
    });
    assert.equal(failed.rows[0].event, 'http_error');
    assert.equal(failed.rows[0].removalConfirmed, false);

    const second = await run(inputFor(), {
        store,
        runId: 'run-3',
        clock: clock(Date.UTC(2026, 10, 8, 18, 0, 0)),
        site: shop(absent),
    });
    assert.equal(second.rows[0].availability, 'variant_not_found');
    assert.equal(second.rows[0].removalConfirmed, false);

    const third = await run(inputFor(), {
        store,
        runId: 'run-4',
        clock: clock(Date.UTC(2026, 10, 8, 19, 0, 0)),
        site: shop(absent),
    });
    assert.equal(third.rows[0].event, 'removal_confirmed');
    assert.equal(third.rows[0].availability, 'removed');
    assert.notEqual(third.rows[0].availability, 'out_of_stock');
});

test('250 variants make a missing selection unknown and an included selection usable', async () => {
    const variants = Array.from({ length: 250 }, (_, index) => variant({
        id: index + 1,
        available: false,
        title: `Size ${index + 1}`,
    }));
    const missing = await run(inputFor('999999'), { site: shop(productDocument({ variants })) });
    assert.equal(missing.rows[0].availability, 'truncated');
    assert.equal(missing.rows[0].event, 'truncated');
    assert.equal(missing.rows[0].charged, false);
    assert.equal(missing.rows[0].returnedVariantCount, 250);

    const present = await run(inputFor('250'), { site: shop(productDocument({ variants })) });
    assert.equal(present.rows[0].availability, 'out_of_stock');
    assert.equal(present.rows[0].variantCoverage, 'truncated');
    assert.equal(present.rows[0].charged, true);
});

test('malformed prices and currencies are not invented', async () => {
    const result = await run(inputFor(), {
        site: shop(productDocument({
            currency: 'usd',
            variants: [variant({ id: 794864229, available: true, price: '12.99' })],
        })),
    });
    assert.equal(result.rows[0].availability, 'in_stock');
    assert.equal(result.rows[0].priceMinor, null);
    assert.equal(result.rows[0].priceStatus, 'malformed');
    assert.equal(result.rows[0].currency, null);
    assert.equal(result.rows[0].currencyStatus, 'malformed');
    assert.equal(result.rows[0].charged, true);
});

test('currency changes do not become price drops and cart tokens are never logged', async () => {
    const store = memoryStore();
    const token = 'cart-token-SECRET-VALUE';
    const routes = (currency, price) => scriptedSite({
        [`${HOST}/robots.txt`]: ROBOTS_ALLOW_ALL,
        [`${HOST}/products/coat.js`]: jsonResponse(productDocument({ variants: [variant({ id: 794864229, price })] })),
        [`${HOST}/cart.js`]: jsonResponse({ token, currency, items: [] }),
    });
    const first = await run(inputFor(), { store, site: routes('USD', 5000) });
    assert.equal(first.rows[0].currency, 'USD');
    assert.equal(first.rows[0].currencySource, 'shopify_ajax_cart');
    assert.equal(first.rows[0].countryEmulation, false);
    assert.equal(JSON.stringify(first.rows).includes(token), false);
    assert.equal(first.logs.join('\n').includes(token), false);

    const second = await run(inputFor(), {
        store,
        runId: 'run-2',
        clock: clock(Date.UTC(2026, 10, 8, 17, 0, 0)),
        site: routes('EUR', 1000),
    });
    assert.equal(second.rows[0].event, 'currency_changed');
    assert.equal(second.rows[0].priceComparison, 'skipped_currency_changed');
    assert.equal(second.rows[0].changes.includes('price'), false);
    assert.equal(second.logs.join('\n').includes(token), false);
});

test('duplicate variants collapse and several variants of one product charge once', async () => {
    const result = await run({
        watchlist: [
            { productUrl: URL, variantId: '794864229', label: 'one' },
            { productUrl: URL, variantId: '794864229', label: 'two' },
            { productUrl: URL, variantId: '794864233', label: 'three' },
        ],
    }, {
        site: shop(productDocument({
            variants: [
                variant({ id: 794864229, available: true, price: 1000 }),
                variant({ id: 794864233, available: false, price: 1000 }),
            ],
        })),
    });
    assert.equal(result.rows.length, 2);
    assert.deepEqual(result.rows[0].labels, ['one', 'two']);
    assert.equal(result.summary.duplicatesCollapsed, 1);
    assert.equal(result.charges.length, 1);
    assert.equal(result.summary.productsCharged, 1);
    assert.equal(result.rows[1].availability, 'out_of_stock');
});

test('caps, proxies, notifications, and empty input fail before any request', async () => {
    const site = shop(coat());
    const cases = [
        { watchlist: [] },
        { watchlist: Array.from({ length: 6 }, (_, index) => ({ productUrl: `https://demo.shop.test/products/p${index}`, variantId: '5' })) },
        { watchlist: Array.from({ length: 21 }, (_, index) => ({ productUrl: URL, variantId: String(index + 1) })) },
        { ...inputFor(), maxRequests: 13 },
        { ...inputFor(), timeoutSeconds: 61 },
        { ...inputFor(), notifications: true },
        { ...inputFor(), proxyConfiguration: { useApifyProxy: true } },
        { watchlist: [{ productUrl: 'https://user:pw@demo.shop.test/products/coat', variantId: '5' }] },
        { watchlist: [{ productUrl: 'http://127.0.0.1/products/coat', variantId: '5' }] },
    ];
    for (const input of cases) {
        await assert.rejects(() => run(input, { site }), FatalInputError);
    }
    assert.equal(site.calls.length, 0);
});

test('lowering the request cap is honored and a redirect consumes budget', async () => {
    let productCalls = 0;
    const result = await run({ ...inputFor(), maxRequests: 2 }, {
        site: scriptedSite({
            [`${HOST}/robots.txt`]: ROBOTS_NO_CART,
            [`${HOST}/products/coat.js`]: () => {
                productCalls += 1;
                return { status: 302, headers: { location: 'https://demo.shop.test/products/coat.js' }, body: '' };
            },
        }),
    });
    assert.equal(productCalls, 1);
    assert.equal(result.summary.requestsUsed, 2);
    assert.equal(result.rows[0].charged, false);
    assert.equal(result.rows[0].reason, 'request_budget_exhausted');
});

test('the run stops at its own deadline and does not fetch the remaining product', async () => {
    const time = clock();
    const site = scriptedSite({
        [`${HOST}/robots.txt`]: ROBOTS_NO_CART,
        [`${HOST}/products/coat.js`]: async () => {
            await time.sleep(6_000);
            return jsonResponse(coat());
        },
        'other.shop.test/robots.txt': ROBOTS_NO_CART,
        'other.shop.test/products/hat.js': jsonResponse(productDocument({
            handle: 'hat',
            variants: [variant({ id: 5 })],
        })),
    });
    const result = await run({
        watchlist: [
            { productUrl: URL, variantId: '794864229' },
            { productUrl: 'https://other.shop.test/products/hat', variantId: '5' },
        ],
        timeoutSeconds: 5,
    }, { site, clock: time });
    assert.equal(result.rows.find((row) => row.productHandle === 'coat').availability, 'in_stock');
    const hat = result.rows.find((row) => row.productHandle === 'hat');
    assert.equal(hat.reason, 'timeout');
    assert.equal(hat.charged, false);
    assert.equal(hat.baselinePreserved, true);
    assert.equal(site.calls.some((call) => call.hostname === 'other.shop.test'), false);
});

test('same-host requests are at least one second apart', async () => {
    const time = clock();
    const stamps = [];
    const site = shop(coat());
    const original = site.transport;
    site.transport = async (args) => {
        stamps.push({ host: args.hostname, at: time.now() });
        return original(args);
    };
    await run(inputFor(), { site, clock: time });
    const gaps = stamps.slice(1).map((stamp, index) => stamp.at - stamps[index].at);
    assert.ok(gaps.every((gap) => gap >= 1000));
});

test('a private DNS answer is blocked and does not charge', async () => {
    const result = await run(inputFor(), {
        site: scriptedSite({
            [`${HOST}/robots.txt`]: ROBOTS_NO_CART,
        }, {
            [HOST]: [{ address: '10.0.0.8', family: 4 }],
        }),
    });
    assert.equal(result.rows[0].availability, 'blocked');
    assert.equal(result.rows[0].reason, 'private_address');
    assert.equal(result.rows[0].charged, false);
    assert.equal(result.calls.length, 0);
});

test('one blocked product does not cancel a charge for a successful product', async () => {
    const result = await run({
        watchlist: [
            { productUrl: URL, variantId: '794864229' },
            { productUrl: 'https://other.shop.test/products/hat', variantId: '5' },
        ],
    }, {
        site: scriptedSite({
            [`${HOST}/robots.txt`]: ROBOTS_NO_CART,
            [`${HOST}/products/coat.js`]: jsonResponse(coat()),
            'other.shop.test/robots.txt': ROBOTS_NO_CART,
            'other.shop.test/products/hat.js': { status: 403, headers: {}, body: '' },
        }),
    });
    assert.equal(result.summary.productsCharged, 1);
    assert.equal(result.rows.find((row) => row.productHandle === 'hat').availability, 'blocked');
    assert.equal(result.rows.find((row) => row.productHandle === 'hat').charged, false);
});

test('an unchanged verification row is still emitted and charged', async () => {
    const store = memoryStore();
    await run(inputFor(), { store, site: shop(coat({ price: 2200 })) });
    const second = await run(inputFor(), {
        store,
        runId: 'run-2',
        clock: clock(Date.UTC(2026, 10, 8, 17, 0, 0)),
        site: shop(coat({ price: 2200 })),
    });
    assert.equal(second.rows[0].event, 'unchanged');
    assert.equal(second.rows[0].charged, true);
    assert.equal(second.rows[0].previousAvailability, 'in_stock');
});

test('rows use the stable field set and never report a quantity', async () => {
    const result = await run(inputFor(), { site: shop(coat()) });
    assert.deepEqual(Object.keys(result.rows[0]).sort(), [...ROW_KEYS].sort());
    assert.equal(result.rows[0].quantity, null);
    assert.equal(result.summary.countryEmulation, false);
    assert.equal(result.summary.proxyUsed, false);
});

test('overlapping runs cannot overwrite a good snapshot or turn an error into a sellout', async () => {
    const store = memoryStore();
    const time = clock();
    await run(inputFor(), { store, clock: time, site: shop(coat({ available: true, price: 12900 })) });
    const original = structuredClone(snap(store, 'run-1'));
    const later = clock(time.now() + 10_000);
    const [failed, sold] = await Promise.all([
        run(inputFor(), {
            store,
            runId: 'run-error',
            clock: later,
            site: scriptedSite({
                [`${HOST}/robots.txt`]: ROBOTS_NO_CART,
                [`${HOST}/products/coat.js`]: { status: 500, headers: {}, body: '' },
            }),
        }),
        run(inputFor(), {
            store,
            runId: 'run-sold',
            clock: clock(later.now()),
            site: shop(coat({ available: false, price: 12900 })),
        }),
    ]);
    assert.deepEqual(snap(store, 'run-1'), original);
    assert.equal(Object.values(snap(store, 'run-error').variants)[0].kind, 'non_definitive');
    assert.notEqual(Object.values(snap(store, 'run-error').variants)[0].availability, 'out_of_stock');
    assert.equal(failed.rows[0].previousAvailability, 'in_stock');
    assert.equal(failed.rows[0].charged, false);
    assert.equal(Object.values(snap(store, 'run-sold').variants)[0].availability, 'out_of_stock');
    assert.equal(Object.values(snap(store, 'run-sold').variants)[0].observedAvailable, false);
    assert.equal(sold.rows[0].event, 'availability_changed');
    assert.equal(store.sets.filter((key) => key === snapshotKey('run-1')).length, 1);
});

test('a later run still sees the last good availability after an error snapshot', async () => {
    const store = memoryStore();
    await run(inputFor(), { store, site: shop(coat({ available: true })) });
    await run(inputFor(), {
        store,
        runId: 'run-error',
        clock: clock(Date.UTC(2026, 10, 8, 17, 0, 0)),
        site: scriptedSite({
            [`${HOST}/robots.txt`]: ROBOTS_NO_CART,
            [`${HOST}/products/coat.js`]: { status: 500, headers: {}, body: '' },
        }),
    });
    const next = await run(inputFor(), {
        store,
        runId: 'run-next',
        clock: clock(Date.UTC(2026, 10, 8, 18, 0, 0)),
        site: shop(coat({ available: true })),
    });
    assert.equal(next.rows[0].previousAvailability, 'in_stock');
    assert.equal(next.rows[0].event, 'unchanged');
    assert.notEqual(next.rows[0].event, 'availability_changed');
});

test('another scope and another locale are not used as this variant baseline', async () => {
    const foreignKey = snapshotKey('run-foreign');
    const store = memoryStore({
        [foreignKey]: {
            schemaVersion: 1,
            ruleVersion: '1.1.0',
            recordType: 'run_snapshot',
            status: 'complete',
            scope: 'task:other-customer',
            runId: 'run-foreign',
            startedAt: '2026-11-08T12:00:00.000Z',
            completedAt: '2026-11-08T12:00:02.000Z',
            variants: {
                'https://demo.shop.test||coat|794864229': {
                    kind: 'definitive',
                    availability: 'out_of_stock',
                    observedAvailable: false,
                    priceMinor: 1,
                    priceStatus: 'integer',
                    currency: 'USD',
                    currencyStatus: 'observed',
                },
            },
        },
    });
    const foreignBefore = structuredClone(store.dump()[foreignKey]);
    const result = await run({
        ...inputFor(),
        previousSnapshot: {
            schemaVersion: 1,
            status: 'complete',
            scope: 'task:task-1',
            runId: 'run-en',
            startedAt: '2026-11-08T13:00:00.000Z',
            completedAt: '2026-11-08T13:00:02.000Z',
            variants: {
                'https://demo.shop.test|en|coat|794864229': {
                    kind: 'definitive',
                    availability: 'in_stock',
                    observedAvailable: true,
                    priceMinor: 5000,
                    priceStatus: 'integer',
                    currency: 'EUR',
                    currencyStatus: 'observed',
                },
            },
        },
    }, { store, site: shop(coat({ available: false, price: 1000 })) });
    assert.equal(result.rows[0].previousAvailability, null);
    assert.equal(result.rows[0].event, 'initial_observation');
    assert.equal(result.rows[0].event === 'price_changed', false);
    assert.deepEqual(store.dump()[foreignKey], foreignBefore);
    assert.ok(result.summary.limitations.includes('previous_snapshot_scope_mismatch_ignored') === false);
});

test('an unknown currency does not become a price change and a partial variant is not charged', async () => {
    const store = memoryStore();
    await run(inputFor(), {
        store,
        site: shop(productDocument({ variants: [variant({ id: 794864229, available: true, price: 5000 })] })),
    });
    const changed = await run(inputFor(), {
        store,
        runId: 'run-2',
        clock: clock(Date.UTC(2026, 10, 8, 18, 0, 0)),
        site: shop(productDocument({ variants: [variant({ id: 794864229, available: true, price: 1000 })] })),
    });
    assert.equal(changed.rows[0].event, 'unchanged');
    assert.equal(changed.rows[0].priceComparison, 'not_confirmed_currency_unknown');
    assert.equal(changed.rows[0].changes.includes('price'), false);
    assert.equal(changed.rows[0].chargeScope, 'availability_only');

    const partial = await run({
        watchlist: [
            { productUrl: URL, variantId: '794864229' },
            { productUrl: URL, variantId: '794864233' },
        ],
    }, {
        runId: 'run-partial',
        site: shop(productDocument({
            variants: [
                variant({ id: 794864229, available: true, price: 1000 }),
                { id: 794864233, title: 'Medium', available: 'yes', price: 1000 },
            ],
        })),
    });
    assert.equal(partial.charges.length, 0);
    assert.equal(partial.summary.productsCharged, 0);
    assert.equal(partial.rows.every((row) => row.charged === false), true);
    assert.equal(partial.rows.find((row) => row.variantId === '794864229').availability, 'in_stock');
    assert.equal(partial.rows.find((row) => row.variantId === '794864233').availability, 'unknown');
});

function snap(store, runId) {
    return store.dump()[snapshotKey(runId)];
}
