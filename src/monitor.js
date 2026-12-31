import { CHARGE_EVENT, HARD_LIMITS, ROW_KEYS, RULE_VERSION, SOURCE } from './constants.js';
import { createCharger } from './billing.js';
import { analyzeProductDocument, classifyVariant, isDefinitiveAvailability } from './classify.js';
import { FatalInputError } from './errors.js';
import { createBudget, createPinnedFetcher } from './http.js';
import { parseCurrency } from './money.js';
import { crawlDelayBlocks, parseRobots, pathAllowed } from './robots.js';
import { appendSnapshot, buildSnapshot, loadSnapshotHistory } from './state.js';
import { endpointFromPath, normalizeLabel, normalizeLocale, normalizeVariantId, parseProductUrl, productIdentity, variantIdentity } from './urls.js';

export function resolveScope(env, input) {
    const taskId = env?.APIFY_ACTOR_TASK_ID;
    const userId = env?.APIFY_USER_ID;
    const runId = env?.APIFY_ACTOR_RUN_ID;
    if (typeof taskId === 'string' && taskId.trim()) {
        return { scope: `task:${taskId.trim()}`, persistent: true, ignoredStateScope: Boolean(input?.stateScope) };
    }
    if (input?.stateScope) {
        if (typeof userId === 'string' && userId.trim()) {
            return { scope: `user:${userId.trim()}:scope:${input.stateScope}`, persistent: true, ignoredStateScope: false };
        }
        return { scope: `local:${input.stateScope}`, persistent: true, local: true, ignoredStateScope: false };
    }
    return { scope: `run:${runId || 'local'}`, persistent: false, ignoredStateScope: false };
}

export function resolveLimits(input) {
    const limits = {
        maxProducts: HARD_LIMITS.maxProducts,
        maxVariants: HARD_LIMITS.maxVariants,
        maxRequests: HARD_LIMITS.maxRequests,
        timeoutSeconds: HARD_LIMITS.timeoutSeconds,
    };
    for (const key of Object.keys(limits)) {
        if (input?.[key] === undefined || input?.[key] === null) continue;
        const value = input[key];
        const min = key === 'timeoutSeconds' ? HARD_LIMITS.minTimeoutSeconds : 1;
        if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
            throw new FatalInputError(`${key} must be an integer of at least ${min}`);
        }
        if (value > HARD_LIMITS[key]) {
            throw new FatalInputError(`${key} cannot exceed ${HARD_LIMITS[key]}`);
        }
        limits[key] = value;
    }
    return limits;
}

export function assertNoForbiddenFeatures(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new FatalInputError('input must be an object');
    }
    if (input.notifications === true) throw new FatalInputError('notifications are not supported');
    const proxy = input.proxyConfiguration;
    if (proxy && typeof proxy === 'object') {
        if (proxy.useApifyProxy === true) throw new FatalInputError('proxies are not supported');
        if (Array.isArray(proxy.proxyUrls) && proxy.proxyUrls.length > 0) throw new FatalInputError('proxies are not supported');
    }
}

export function normalizeWatchlist(watchlist, limits) {
    if (!Array.isArray(watchlist) || watchlist.length === 0) {
        throw new FatalInputError('watchlist must contain at least one product URL and variant ID');
    }
    const errors = [];
    const map = new Map();
    watchlist.forEach((item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            errors.push({ index, error: 'item_invalid' });
            return;
        }
        const product = parseProductUrl(item.productUrl);
        if (product.error) {
            errors.push({ index, error: product.error });
            return;
        }
        const locale = normalizeLocale(item.locale);
        if (locale.error) {
            errors.push({ index, error: locale.error });
            return;
        }
        if (locale.locale && product.locale && locale.locale !== product.locale) {
            errors.push({ index, error: 'locale_conflict' });
            return;
        }
        if (locale.locale && !product.locale) {
            product.locale = locale.locale;
            product.productPath = `/${locale.locale}/products/${product.handle}.js`;
            product.productUrl = `https://${product.hostname}/${locale.locale}/products/${product.handle}`;
        }
        const variantId = normalizeVariantId(item.variantId);
        if (!variantId) {
            errors.push({ index, error: 'variant_id_invalid' });
            return;
        }
        const labelResult = normalizeLabel(item.label);
        if (labelResult?.error) {
            errors.push({ index, error: labelResult.error });
            return;
        }
        const variantKey = variantIdentity(product, variantId);
        const existing = map.get(variantKey);
        if (existing) {
            if (labelResult?.label && !existing.labels.includes(labelResult.label)) existing.labels.push(labelResult.label);
            existing.duplicates += 1;
            return;
        }
        map.set(variantKey, {
            variantId,
            labels: labelResult?.label ? [labelResult.label] : [],
            product,
            productKey: productIdentity(product),
            variantKey,
            duplicates: 0,
        });
    });
    if (errors.length > 0) throw new FatalInputError('watchlist has invalid items', errors);
    const items = [...map.values()];
    const productKeys = new Set(items.map((item) => item.productKey));
    if (productKeys.size > limits.maxProducts) {
        throw new FatalInputError(`unique products ${productKeys.size} exceed cap ${limits.maxProducts}`);
    }
    if (items.length > limits.maxVariants) {
        throw new FatalInputError(`selected variants ${items.length} exceed cap ${limits.maxVariants}`);
    }
    const groups = [];
    const grouped = new Map();
    for (const item of items) {
        let group = grouped.get(item.productKey);
        if (!group) {
            group = { productKey: item.productKey, product: item.product, items: [] };
            grouped.set(item.productKey, group);
            groups.push(group);
        }
        group.items.push(item);
    }
    return {
        groups,
        duplicatesCollapsed: items.reduce((sum, item) => sum + item.duplicates, 0),
        variantCount: items.length,
        productCount: productKeys.size,
    };
}

// Read-only reconciliation; delayed dataset visibility must never cause a write replay.
export async function verifyDatasetRows(rows, readRows, sleep) {
    const identity = (r) => JSON.stringify([r.productUrl, r.variantId, r.event, r.availability,
        r.previousAvailability, r.priceMinor, r.currency, r.charged, r.checkedAt]);
    const expected = rows.map(identity);
    for (const delay of [0, 250, 500, 1000, 2000, 4000]) {
        if (delay) await sleep(delay);
        const actual = await readRows(rows.length + 1);
        if (Array.isArray(actual) && actual.length === expected.length && actual.every((r, i) => identity(r) === expected[i])) {
            return;
        }
        if (Array.isArray(actual) && actual.length > expected.length) break;
    }
    throw new Error('Dataset rows could not be reconciled; snapshot not attempted. No write replay.');
}

export async function runMonitor(input, deps) {
    assertNoForbiddenFeatures(input);
    const limits = resolveLimits(input ?? {});
    const watch = normalizeWatchlist(input.watchlist, limits);
    const scope = resolveScope(deps.env ?? {}, input);
    const startedAtMs = deps.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const deadlineMs = startedAtMs + (limits.timeoutSeconds * 1000);
    const history = await loadSnapshotHistory(deps.store, {
        scope: scope.scope,
        startedAt,
        previousSnapshot: input.previousSnapshot,
        maxSnapshots: HARD_LIMITS.maxSnapshots,
    });
    const folded = history.folded;
    const records = new Map();
    const budget = createBudget(limits.maxRequests);
    const robotsCache = new Map();
    const currencyCache = new Map();
    const runLimitations = [
        'no_country_emulation',
        'quantity_always_null',
        'price_integer_unconverted',
        'no_proxy',
        'no_browser',
    ];
    if (!scope.persistent) runLimitations.push('baseline_ephemeral_without_task_or_previous_snapshot');
    if (scope.ignoredStateScope) runLimitations.push('state_scope_ignored_task_wins');
    if (history.truncated) runLimitations.push('snapshot_history_truncated_store_baseline_ignored');
    if (!history.trusted) runLimitations.push('store_history_untrusted');
    if (history.rejections.some((rejection) => rejection.reason === 'scope_mismatch')) {
        runLimitations.push('previous_snapshot_scope_mismatch_ignored');
    }
    if (history.rejections.length > 0) runLimitations.push('previous_snapshot_rejected');
    if (watch.duplicatesCollapsed > 0) runLimitations.push('duplicate_watch_entries_collapsed');

    let fetcher;
    const allow = async (url) => {
        if (url.pathname === '/robots.txt') return true;
        const endpoint = endpointFromPath(url.hostname, url.pathname);
        if (endpoint.error || (endpoint.purpose !== 'product' && endpoint.purpose !== 'currency')) return false;
        const robots = await loadRobots(url.hostname.toLowerCase());
        if (!robots.ok) return false;
        return robots.allows(url.pathname);
    };
    fetcher = createPinnedFetcher({
        resolve: deps.resolve,
        transport: deps.transport,
        now: deps.now,
        sleep: deps.sleep,
        budget,
        deadlineMs,
        allow,
    });

    async function loadRobots(hostname) {
        const cached = robotsCache.get(hostname);
        if (cached) return cached;
        const pending = { ok: false, reason: 'robots_reentered', allows: () => false };
        robotsCache.set(hostname, pending);
        const response = await fetcher.fetch(`https://${hostname}/robots.txt`);
        let record;
        if (!response.received) {
            record = { ok: false, reason: response.reason || 'robots_unavailable', allows: () => false };
        } else if (response.status === 404) {
            record = { ok: true, reason: 'no_robots', allows: () => true };
        } else if (response.status !== 200 || isHtml(response.headers, response.body)) {
            record = { ok: false, reason: `robots_http_${response.status ?? 'none'}`, allows: () => false };
        } else {
            const parsed = parseRobots(response.body || '');
            if (crawlDelayBlocks(parsed.crawlDelayMs)) {
                record = { ok: false, reason: 'robots_crawl_delay', allows: () => false, crawlDelayMs: parsed.crawlDelayMs };
            } else {
                record = {
                    ok: true,
                    reason: null,
                    crawlDelayMs: parsed.crawlDelayMs,
                    allows(pathname) {
                        return pathAllowed(parsed.rules, pathname, '');
                    },
                };
            }
        }
        robotsCache.set(hostname, record);
        return record;
    }

    const charger = deps.charger ?? createCharger({
        chargeFn: deps.chargeFn,
        store: deps.store,
        runId: deps.runId,
        scope: scope.scope,
    });
    const rows = [];
    let stopForCharge = false;
    const checkedProductKeys = [];

    for (const group of watch.groups) {
        if (stopForCharge) {
            rows.push(...rowsForGroup(group, failureOutcome('unknown', 'unknown', 'charge_limit_reached'), scope, limits, folded, records, deps.now()));
            continue;
        }
        if (deps.now() > deadlineMs) {
            rows.push(...rowsForGroup(group, failureOutcome('unknown', 'unknown', 'timeout'), scope, limits, folded, records, deps.now()));
            continue;
        }
        if (budget.remaining() < 1) {
            rows.push(...rowsForGroup(group, failureOutcome('unknown', 'unknown', 'request_budget_exhausted'), scope, limits, folded, records, deps.now()));
            continue;
        }
        const outcome = await checkGroup({
            group,
            fetcher,
            loadRobots,
            budget,
            deadlineMs,
            now: deps.now,
            currencyCache,
            runLimitations,
        });
        const checkedAt = new Date(deps.now()).toISOString();
        const decisions = group.items.map((item) => {
            const decision = classifyVariant({
                baseline: folded.get(item.variantKey) ?? null,
                checkedAt,
                outcome: outcome.perVariant(item),
            });
            if (decision.next) records.set(item.variantKey, { ...decision.next, variantKey: item.variantKey });
            return { item, decision };
        });
        const definitive = decisions.every(({ decision }) => isDefinitiveAvailability(decision.availability));
        const currencyObserved = decisions.every(({ decision }) => decision.currencyStatus === 'observed');
        let charge = {
            charged: false,
            reason: 'not_eligible',
            eventName: null,
            chargedCount: 0,
            chargeScope: 'not_charged',
        };
        if (definitive) {
            charge = await charger.chargeProduct(group.productKey);
            charge.chargeScope = currencyObserved ? 'availability_with_observed_currency' : 'availability_only';
            checkedProductKeys.push(group.productKey);
            if (!charge.charged && charge.reason === 'charge_limit_reached') stopForCharge = true;
        }
        for (const { item, decision } of decisions) {
            rows.push(buildRow({ item, decision, charge, scope, limits, sourceUrl: outcome.sourceUrl, checkedAt }));
        }
        deps.log?.info?.(JSON.stringify({
            event: 'product_checked',
            host: group.product.hostname,
            handle: group.product.handle,
            httpStatus: outcome.httpStatus ?? null,
            reason: outcome.reason ?? null,
            charged: charge.charged,
            chargeReason: charge.reason,
        }));
    }

    const completedAt = new Date(deps.now()).toISOString();
    const snapshot = buildSnapshot({
        scope: scope.scope,
        runId: deps.runId,
        startedAt,
        completedAt,
        variants: Object.fromEntries(records),
    });
    // Production passes a delivery callback. Do not consume a change event
    // in the baseline until the corresponding dataset rows are delivered.
    for (const row of rows) {
        row.requestsUsed = budget.used;
        row.requestLimit = limits.maxRequests;
    }
    if (deps.deliverRows) await deps.deliverRows(rows);
    let baselineWrite = 'not_written';
    if (deps.store?.set) {
        const appended = await appendSnapshot(deps.store, snapshot);
        baselineWrite = appended.reason;
        if (!appended.written) runLimitations.push(`snapshot_not_replaced:${appended.reason}`);
    }
    for (const row of rows) {
        row.baselineWrite = baselineWrite;
        row.requestsUsed = budget.used;
        row.requestLimit = limits.maxRequests;
    }

    const finishedAt = new Date(deps.now()).toISOString();
    const summary = {
        ruleVersion: RULE_VERSION,
        fatal: false,
        message: null,
        stateScope: scope.scope,
        statePersistent: scope.persistent,
        baselineWrite,
        productsConsidered: watch.productCount,
        productsCharged: rows.reduce((set, row) => {
            if (row.charged) set.add(`${row.productUrl}|${row.productHandle}`);
            return set;
        }, new Set()).size,
        variantRows: rows.length,
        datasetRowsDelivered: deps.deliverRows ? rows.length : null,
        duplicatesCollapsed: watch.duplicatesCollapsed,
        eventCounts: countBy(rows, 'event'),
        availabilityCounts: countBy(rows, 'availability'),
        requestsUsed: budget.used,
        requestLimit: limits.maxRequests,
        limits: {
            maxProducts: limits.maxProducts,
            maxVariants: limits.maxVariants,
            maxRequests: limits.maxRequests,
            timeoutSeconds: limits.timeoutSeconds,
            hardMaxProducts: HARD_LIMITS.maxProducts,
            hardMaxVariants: HARD_LIMITS.maxVariants,
            hardMaxRequests: HARD_LIMITS.maxRequests,
            hardTimeoutSeconds: HARD_LIMITS.timeoutSeconds,
            memoryMbytes: HARD_LIMITS.memoryMbytes,
            maxVariantsInProductResponse: HARD_LIMITS.variantResponseCap,
            rateLimitPerHostMs: HARD_LIMITS.rateLimitMs,
            maxRetriesPerFetch: HARD_LIMITS.maxRetries,
            maxRedirectsPerFetch: HARD_LIMITS.maxRedirects,
            maxRetryAfterMs: HARD_LIMITS.maxRetryAfterMs,
        },
        countryEmulation: false,
        proxyUsed: false,
        notificationsSent: false,
        chargeEvent: CHARGE_EVENT,
        proposedEventPriceUsd: 0.005,
        priceMeasured: false,
        billingDefinition: {
            successMeans: 'availability_classification',
            confirmedPriceCheck: false,
            currencyUnknownIsNotAPriceCheck: true,
        },
        snapshot,
        charges: uniqueCharges(rows),
        limitations: [...new Set(runLimitations)],
        startedAt,
        finishedAt,
        quantity: null,
    };
    return { rows, summary };
}

async function checkGroup({ group, fetcher, loadRobots, budget, deadlineMs, now, currencyCache, runLimitations }) {
    const { product } = group;
    const robots = await loadRobots(product.hostname);
    if (!robots.ok) {
        return groupFailure('blocked', 'blocked', robots.reason || 'robots_unavailable', { limitations: ['robots_blocked'] });
    }
    if (!robots.allows(product.productPath)) {
        return groupFailure('blocked', 'blocked', 'robots_disallowed', { limitations: ['robots_disallowed'] });
    }
    if (now() > deadlineMs) return groupFailure('unknown', 'unknown', 'timeout');
    if (budget.remaining() < 1) return groupFailure('unknown', 'unknown', 'request_budget_exhausted');
    const response = await fetcher.fetch(`${product.origin}${product.productPath}`);
    if (!response.received) {
        const availability = response.blocked ? 'unsupported' : 'unknown';
        const event = response.blocked ? 'unsupported' : response.reason === 'rate_limited' ? 'rate_limited' : 'unknown';
        return groupFailure(availability, event === 'unknown' && response.reason === 'timeout' ? 'unknown' : event, response.reason || 'fetch_failed', {
            httpStatus: response.status ?? null,
        });
    }
    if (response.reason === 'rate_limited' || response.status === 429) {
        return groupFailure('rate_limited', 'rate_limited', 'rate_limited', { httpStatus: response.status });
    }
    if (response.status === 401 || response.status === 403) {
        return groupFailure('blocked', 'blocked', response.status === 401 ? 'unauthorized' : 'forbidden', { httpStatus: response.status });
    }
    if (response.status === 404) {
        return groupFailure('http_error', 'http_error', 'product_not_found', { httpStatus: 404 });
    }
    if (response.status < 200 || response.status >= 300) {
        return groupFailure('http_error', 'http_error', `http_${response.status}`, { httpStatus: response.status });
    }
    if (isHtml(response.headers, response.body)) {
        return groupFailure('unsupported', 'unsupported', 'not_product_json', { httpStatus: response.status, sourceUrl: response.finalUrl });
    }
    let json;
    try {
        json = JSON.parse(response.body);
    } catch {
        return groupFailure('unsupported', 'unsupported', 'malformed_json', { httpStatus: response.status });
    }
    const document = analyzeProductDocument(json);
    if (!document.valid) {
        return groupFailure('unsupported', 'unsupported', document.reason, { httpStatus: response.status });
    }
    if (document.handle !== product.handle) {
        return groupFailure('unsupported', 'unsupported', 'handle_mismatch', { httpStatus: response.status, sourceUrl: response.finalUrl });
    }
    const final = response.finalUrl ? safeUrl(response.finalUrl) : null;
    const finalEndpoint = final ? endpointFromPath(final.hostname, final.pathname) : null;
    if (!finalEndpoint || finalEndpoint.error || finalEndpoint.purpose !== 'product'
        || finalEndpoint.handle !== product.handle
        || (finalEndpoint.locale || null) !== (product.locale || null)) {
        return groupFailure('unsupported', 'unsupported', 'redirected_to_different_product', {
            httpStatus: response.status,
            sourceUrl: response.finalUrl,
        });
    }
    const limitations = [];
    if (final.hostname !== product.hostname) limitations.push('host_redirect');
    if (document.duplicateVariantInSource) limitations.push('duplicate_variant_in_source');
    if (document.coverage === 'truncated') limitations.push('variant_response_truncated');
    const currency = await resolveCurrency({
        document,
        product,
        fetcher,
        robots,
        budget,
        deadlineMs,
        now,
        currencyCache,
        limitations,
        runLimitations,
    });
    return {
        httpStatus: response.status,
        reason: null,
        sourceUrl: response.finalUrl,
        perVariant(item) {
            const variant = document.byId.get(item.variantId);
            if (!variant) {
                return {
                    type: 'missing',
                    variantCoverage: document.coverage,
                    returnedVariantCount: document.count,
                    productId: document.productId,
                    httpStatus: response.status,
                    limitations,
                };
            }
            return {
                type: 'present',
                available: variant.available,
                price: variant.price,
                compareAtPrice: variant.compare_at_price,
                variantTitle: typeof variant.title === 'string' ? variant.title : null,
                productId: document.productId,
                variantCoverage: document.coverage,
                returnedVariantCount: document.count,
                httpStatus: response.status,
                currency: currency.parsed,
                currencySource: currency.source,
                limitations,
            };
        },
    };
}

async function resolveCurrency({ document, product, fetcher, robots, budget, deadlineMs, now, currencyCache, limitations, runLimitations }) {
    if (document.currency.currencyStatus === 'observed') {
        return { parsed: document.currency, source: 'shopify_ajax_product' };
    }
    if (document.currency.currencyStatus === 'malformed') {
        limitations.push('currency_malformed');
        return { parsed: document.currency, source: null };
    }
    const cartPath = product.locale ? `/${product.locale}/cart.js` : '/cart.js';
    if (!robots.allows(cartPath)) {
        limitations.push('currency_unknown');
        limitations.push('currency_endpoint_disallowed_by_robots');
        if (!runLimitations.includes('currency_endpoint_disallowed_by_robots')) {
            runLimitations.push('currency_endpoint_disallowed_by_robots');
        }
        return { parsed: { currency: null, currencyStatus: 'unknown' }, source: null };
    }
    const cacheKey = `${product.origin}|${product.locale || ''}`;
    if (currencyCache.has(cacheKey)) return currencyCache.get(cacheKey);
    if (now() > deadlineMs || budget.remaining() < 1) {
        limitations.push('currency_unknown');
        limitations.push('currency_not_requested_budget');
        return { parsed: { currency: null, currencyStatus: 'unknown' }, source: null };
    }
    const response = await fetcher.fetch(`${product.origin}${cartPath}`);
    let parsed = { currency: null, currencyStatus: 'unknown' };
    let source = null;
    if (response.received && response.status === 200 && !isHtml(response.headers, response.body)) {
        try {
            const json = JSON.parse(response.body);
            const currency = json && typeof json === 'object' ? json.currency : null;
            parsed = parseCurrency(currency);
            if (parsed.currencyStatus === 'observed') {
                source = 'shopify_ajax_cart';
                limitations.push('currency_is_client_presentment_not_country');
            } else {
                limitations.push('currency_unknown');
            }
        } catch {
            limitations.push('currency_unknown');
        }
    } else {
        limitations.push('currency_unknown');
        limitations.push('currency_endpoint_unreadable');
    }
    const value = { parsed, source };
    currencyCache.set(cacheKey, value);
    return value;
}

function groupFailure(availability, event, reason, extra = {}) {
    return {
        httpStatus: extra.httpStatus ?? null,
        reason,
        sourceUrl: extra.sourceUrl ?? null,
        perVariant() {
            return {
                type: 'failure',
                availability,
                event,
                reason,
                httpStatus: extra.httpStatus ?? null,
                limitations: extra.limitations ?? [],
                variantCoverage: 'unknown',
                returnedVariantCount: null,
            };
        },
    };
}

function failureOutcome(availability, event, reason) {
    return {
        sourceUrl: null,
        perVariant() {
            return {
                type: 'failure',
                availability,
                event,
                reason,
                httpStatus: null,
                limitations: [],
                variantCoverage: 'unknown',
                returnedVariantCount: null,
            };
        },
    };
}

function rowsForGroup(group, outcome, scope, limits, folded, records, nowMs) {
    const checkedAt = new Date(nowMs).toISOString();
    return group.items.map((item) => {
        const decision = classifyVariant({
            baseline: folded.get(item.variantKey) ?? null,
            checkedAt,
            outcome: outcome.perVariant(),
        });
        if (decision.next) records.set(item.variantKey, { ...decision.next, variantKey: item.variantKey });
        return buildRow({
            item,
            decision,
            charge: {
                charged: false,
                reason: outcome.perVariant().reason === 'charge_limit_reached' ? 'charge_limit_reached' : 'not_eligible',
                eventName: null,
                chargeScope: 'not_charged',
            },
            scope,
            limits,
            sourceUrl: null,
            checkedAt,
        });
    });
}

function buildRow({ item, decision, charge, scope, limits, sourceUrl, checkedAt }) {
    const row = {};
    for (const key of ROW_KEYS) row[key] = null;
    Object.assign(row, {
        label: item.labels[0] ?? null,
        labels: [...item.labels],
        productUrl: item.product.productUrl,
        sourceUrl: sourceUrl ?? null,
        productHandle: item.product.handle,
        productId: decision.productId ?? null,
        variantId: item.variantId,
        variantTitle: decision.variantTitle ?? null,
        availability: decision.availability,
        previousAvailability: decision.previousAvailability,
        event: decision.event,
        changes: decision.changes ?? [],
        priceMinor: decision.priceMinor,
        previousPriceMinor: decision.previousPriceMinor,
        priceStatus: decision.priceStatus,
        priceComparison: decision.priceComparison,
        compareAtPriceMinor: decision.compareAtPriceMinor,
        currency: decision.currency,
        currencyStatus: decision.currencyStatus,
        currencySource: decision.currencySource,
        previousCurrency: decision.previousCurrency,
        countryEmulation: false,
        quantity: null,
        source: SOURCE,
        httpStatus: decision.httpStatus,
        reason: decision.reason,
        checkedAt,
        baselineObservedAt: decision.baselineObservedAt,
        baselinePreserved: decision.baselinePreserved,
        baselineWrite: 'pending',
        consecutiveMissingChecks: decision.consecutiveMissingChecks,
        removalConfirmed: decision.removalConfirmed,
        coverage: 'selected_variants_only',
        variantCoverage: decision.variantCoverage,
        returnedVariantCount: decision.returnedVariantCount,
        variantCap: HARD_LIMITS.variantResponseCap,
        ruleVersion: RULE_VERSION,
        stateScope: scope.scope,
        charged: Boolean(charge.charged),
        chargeEvent: charge.charged ? CHARGE_EVENT : charge.eventName,
        chargeReason: charge.reason,
        chargeScope: charge.chargeScope || 'not_charged',
        requestsUsed: 0,
        requestLimit: limits.maxRequests,
        limitations: decision.limitations ?? [],
    });
    row.quantity = null;
    row.countryEmulation = false;
    return row;
}

function isHtml(headers, body) {
    const type = headers?.['content-type'] || '';
    if (/text\/html|application\/xhtml/i.test(type)) return true;
    const start = String(body ?? '').trimStart().slice(0, 24).toLowerCase();
    return start.startsWith('<!doctype html') || start.startsWith('<html');
}

function safeUrl(value) {
    try {
        return new URL(value);
    } catch {
        return null;
    }
}

function countBy(rows, key) {
    const counts = {};
    for (const row of rows) {
        const value = row[key] ?? 'null';
        counts[value] = (counts[value] ?? 0) + 1;
    }
    return counts;
}

function uniqueCharges(rows) {
    const seen = new Set();
    const charges = [];
    for (const row of rows) {
        const key = `${row.productUrl}|${row.chargeReason}|${row.charged}`;
        if (seen.has(key)) continue;
        seen.add(key);
        charges.push({
            productUrl: row.productUrl,
            charged: row.charged,
            chargeReason: row.chargeReason,
            chargeEvent: row.chargeEvent,
        });
    }
    return charges;
}
