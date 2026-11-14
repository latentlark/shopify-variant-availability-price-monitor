/**
 * Capped live feasibility check. Not part of `npm test`.
 * Uses the Actor's pinned HTTPS client against official Shopify theme demos only.
 * It does not call Apify, cart mutation endpoints, or /cart.js.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { analyzeProductDocument } from '../src/classify.js';
import { createBudget, createPinnedFetcher } from '../src/http.js';
import { runMonitor } from '../src/monitor.js';
import { createRealResolver, createRealTransport } from '../src/net.js';
import { parseRobots, pathAllowed } from '../src/robots.js';

const STORES = [
    {
        host: 'theme-dawn-demo.myshopify.com',
        role: 'Shopify Dawn theme demonstration storefront',
    },
    {
        host: 'theme-refresh-demo.myshopify.com',
        role: 'Shopify Refresh theme demonstration storefront',
    },
    {
        host: 'theme-sense-demo.myshopify.com',
        role: 'Shopify Sense theme demonstration storefront',
    },
];

const MAX_REQUESTS = 48;
const PER_STORE = 10;
const startedAt = new Date();
const calls = [];
let sent = 0;
const realTransport = createRealTransport();
const transport = async (args) => {
    sent += 1;
    if (sent > MAX_REQUESTS) {
        const error = new Error('live_smoke_request_cap');
        error.code = 'live_smoke_request_cap';
        throw error;
    }
    const began = Date.now();
    const response = await realTransport(args);
    calls.push({
        at: new Date().toISOString(),
        host: args.hostname,
        path: args.path.split('?')[0],
        pinnedAddress: args.address,
        status: response.status ?? null,
        contentType: response.headers?.['content-type'] ?? null,
        ms: Date.now() - began,
    });
    return response;
};

const budget = createBudget(MAX_REQUESTS);
const deadlineMs = Date.now() + 180_000;
const hosts = new Set(STORES.map((store) => store.host));
const fetcher = createPinnedFetcher({
    resolve: createRealResolver(),
    transport,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => {
        setTimeout(resolve, ms);
    }),
    budget,
    deadlineMs,
    allow: async (url) => {
        if (!hosts.has(url.hostname)) return false;
        if (url.pathname === '/robots.txt' || url.pathname === '/sitemap.xml') return true;
        if (url.pathname === '/sitemap_products_1.xml') {
            return [...url.searchParams.keys()].every((key) => key === 'from' || key === 'to');
        }
        return /^\/products\/[a-z0-9-]+\.js$/.test(url.pathname) && url.search === '';
    },
});

function locs(xml) {
    return [...String(xml ?? '').matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1].replaceAll('&amp;', '&'));
}

function summarizeProduct(url, response) {
    const base = {
        productUrl: url,
        httpStatus: response.status ?? null,
        contentType: response.headers?.['content-type'] ?? null,
        classified: false,
        reason: response.reason ?? null,
    };
    if (!response.received || response.status !== 200) return base;
    let json;
    try {
        json = JSON.parse(response.body);
    } catch {
        return { ...base, reason: 'malformed_json' };
    }
    const document = analyzeProductDocument(json);
    if (!document.valid) return { ...base, reason: document.reason };
    const expected = new URL(url).pathname.split('/').pop();
    if (document.handle !== expected) return { ...base, reason: 'handle_mismatch', handle: document.handle };
    const first = document.byId.values().next().value;
    return {
        ...base,
        classified: true,
        reason: null,
        handle: document.handle,
        productId: document.productId,
        variantCount: document.count,
        variantCoverage: document.coverage,
        currencyInProductDocument: document.currency.currencyStatus === 'observed' ? document.currency.currency : null,
        firstVariant: first ? {
            id: String(first.id),
            title: typeof first.title === 'string' ? first.title : null,
            available: typeof first.available === 'boolean' ? first.available : null,
            priceMinor: Number.isInteger(first.price) ? first.price : null,
        } : null,
    };
}

async function inspectStore(store) {
    const report = {
        host: store.host,
        role: store.role,
        robotsStatus: null,
        productJsonAllowed: null,
        cartJsAllowed: null,
        productsAttempted: 0,
        productsClassified: 0,
        products: [],
        error: null,
    };
    const robots = await fetcher.fetch(`https://${store.host}/robots.txt`);
    report.robotsStatus = robots.status ?? robots.reason;
    if (!robots.received || robots.status !== 200) {
        report.error = 'robots_unavailable';
        return report;
    }
    const parsed = parseRobots(robots.body);
    report.productJsonAllowed = pathAllowed(parsed.rules, '/products/sample.js');
    report.cartJsAllowed = pathAllowed(parsed.rules, '/cart.js');
    if (!report.productJsonAllowed) {
        report.error = 'product_json_disallowed';
        return report;
    }
    const sitemapLine = String(robots.body).split(/\r?\n/).find((line) => line.toLowerCase().startsWith('sitemap:'));
    const indexUrl = sitemapLine ? sitemapLine.slice(sitemapLine.indexOf(':') + 1).trim() : `https://${store.host}/sitemap.xml`;
    const index = await fetcher.fetch(indexUrl);
    if (!index.received || index.status !== 200) {
        report.error = 'sitemap_unavailable';
        return report;
    }
    const productSitemap = locs(index.body).find((loc) => {
        const url = new URL(loc);
        return url.hostname === store.host && url.pathname === '/sitemap_products_1.xml';
    });
    if (!productSitemap) {
        report.error = 'product_sitemap_missing';
        return report;
    }
    const productIndex = await fetcher.fetch(productSitemap);
    if (!productIndex.received || productIndex.status !== 200) {
        report.error = 'product_sitemap_unavailable';
        return report;
    }
    const products = locs(productIndex.body)
        .map((loc) => {
            try {
                return new URL(loc);
            } catch {
                return null;
            }
        })
        .filter((url) => url && url.hostname === store.host && /^\/products\/[a-z0-9-]+$/.test(url.pathname))
        .slice(0, PER_STORE);
    for (const url of products) {
        if (budget.remaining() < 1 || Date.now() > deadlineMs) break;
        const response = await fetcher.fetch(`${url.origin}${url.pathname}.js`);
        const summary = summarizeProduct(url.origin + url.pathname, response);
        report.products.push(summary);
        report.productsAttempted += 1;
        if (summary.classified) report.productsClassified += 1;
    }
    return report;
}

const stores = [];
for (const store of STORES) {
    stores.push(await inspectStore(store));
}

const demoSource = stores[0]?.products?.find((product) => product.classified && product.firstVariant);
let actorRun = null;
if (demoSource && budget.remaining() >= 2 && Date.now() < deadlineMs) {
    const saved = new Map();
    const store = {
        async get(key) {
            const value = saved.get(key);
            return value === undefined ? null : structuredClone(value);
        },
        async set(key, value) {
            saved.set(key, structuredClone(value));
        },
    };
    actorRun = await runMonitor({
        watchlist: [{
            productUrl: demoSource.productUrl,
            variantId: demoSource.firstVariant.id,
            label: 'dawn-demo-thelma-sandal-black-35',
        }],
    }, {
        env: { APIFY_ACTOR_TASK_ID: 'live-smoke' },
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => {
            setTimeout(resolve, ms);
        }),
        resolve: createRealResolver(),
        transport,
        store,
        chargeFn: async () => ({ chargedCount: 0, eventChargeLimitReached: false, notOnPlatform: true }),
        log: { info() {} },
        runId: 'live-smoke',
    });
}

const attempted = stores.reduce((sum, store) => sum + store.productsAttempted, 0);
const classified = stores.reduce((sum, store) => sum + store.productsClassified, 0);
const storesClassified = stores.filter((store) => store.productsClassified > 0).length;
const evidence = {
    label: 'LIVE_SOURCE_SMOKE',
    notAPlatformRun: true,
    apifyCalled: false,
    cartEndpointCalled: calls.some((call) => call.path.endsWith('/cart.js')),
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    command: 'node scripts/live-smoke.js',
    endpoint: 'GET https://{host}/products/{handle}.js',
    documentation: 'https://shopify.dev/docs/api/ajax/reference/product',
    requestCap: MAX_REQUESTS,
    requestsSent: sent,
    requestsRecorded: calls.length,
    stores,
    calls,
    actorDemo: actorRun ? {
        input: {
            watchlist: [{
                productUrl: demoSource.productUrl,
                variantId: demoSource.firstVariant.id,
                label: 'dawn-demo-thelma-sandal-black-35',
            }],
        },
        rows: actorRun.rows,
        summary: actorRun.summary,
        billing: 'Local smoke returned not_on_platform. Actor.charge was not called and no platform credit was spent.',
    } : null,
    gate: {
        storesWithClassifiedProduct: storesClassified,
        productsAttempted: attempted,
        productsClassified: classified,
        classifiedRate: attempted === 0 ? 0 : classified / attempted,
        targetStores: 3,
        targetProducts: 30,
        targetRate: 0.95,
        passed: storesClassified >= 3 && classified >= 30 && (classified / attempted) >= 0.95,
    },
};

await mkdir(new URL('../evidence/', import.meta.url), { recursive: true });
await mkdir(new URL('../examples/', import.meta.url), { recursive: true });
await writeFile(new URL('../evidence/live-smoke.json', import.meta.url), `${JSON.stringify(evidence, null, 2)}\n`);
if (actorRun) {
    await writeFile(new URL('../examples/official-theme-demo.input.json', import.meta.url), `${JSON.stringify(evidence.actorDemo.input, null, 2)}\n`);
    await writeFile(new URL('../examples/official-theme-demo.output.json', import.meta.url), `${JSON.stringify({
        rows: actorRun.rows,
        summary: actorRun.summary,
    }, null, 2)}\n`);
}
console.log(JSON.stringify({
    requestsSent: sent,
    classified,
    attempted,
    storesClassified,
    passed: evidence.gate.passed,
    demo: demoSource ? { url: demoSource.productUrl, variantId: demoSource.firstVariant.id } : null,
}, null, 2));
