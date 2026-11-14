import { HARD_LIMITS } from './constants.js';
import { compareMoney, parseCurrency, parsePriceMinor } from './money.js';
import { normalizeVariantId } from './urls.js';

export function analyzeProductDocument(json) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
        return { valid: false, reason: 'malformed_json' };
    }
    if (typeof json.handle !== 'string' || !Array.isArray(json.variants)) {
        return { valid: false, reason: 'not_product_document' };
    }
    const count = json.variants.length;
    const byId = new Map();
    let duplicateVariantInSource = false;
    for (const variant of json.variants) {
        if (!variant || typeof variant !== 'object') continue;
        const id = variantIdOf(variant.id);
        if (!id) continue;
        if (byId.has(id)) {
            duplicateVariantInSource = true;
            continue;
        }
        byId.set(id, variant);
    }
    return {
        valid: true,
        handle: json.handle.toLowerCase(),
        productId: variantIdOf(json.id),
        coverage: count >= HARD_LIMITS.variantResponseCap ? 'truncated' : 'complete',
        count,
        byId,
        duplicateVariantInSource,
        currency: parseCurrency(Object.hasOwn(json, 'currency') ? json.currency : null),
    };
}

function variantIdOf(value) {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
    return normalizeVariantId(value);
}

export function classifyVariant({ baseline, checkedAt, outcome }) {
    const previous = baseline ?? null;
    const common = {
        previousAvailability: previous?.availability ?? null,
        previousPriceMinor: previous && previous.priceStatus === 'integer' ? previous.priceMinor : null,
        previousCurrency: previous && previous.currencyStatus === 'observed' ? previous.currency : null,
        baselineObservedAt: previous?.observedAt ?? null,
        consecutiveMissingChecks: previous?.consecutiveMissing ?? 0,
        pendingAbsence: Boolean(previous?.pendingAbsence),
        removalConfirmed: false,
        baselinePreserved: true,
        next: null,
        changes: [],
        limitations: outcome.limitations ? [...outcome.limitations] : [],
        httpStatus: outcome.httpStatus ?? null,
        reason: outcome.reason ?? null,
        variantTitle: null,
        productId: outcome.productId ?? previous?.productId ?? null,
        priceMinor: null,
        priceStatus: 'absent',
        priceComparison: 'not_comparable',
        compareAtPriceMinor: null,
        currency: null,
        currencyStatus: 'unknown',
        currencySource: null,
        variantCoverage: outcome.variantCoverage ?? 'unknown',
        returnedVariantCount: outcome.returnedVariantCount ?? null,
    };

    if (outcome.type === 'failure') {
        return {
            ...common,
            availability: outcome.availability,
            event: outcome.event,
            consecutiveMissingChecks: 0,
            baselinePreserved: true,
            next: {
                kind: 'non_definitive',
                absenceStep: 0,
                availability: outcome.availability,
                observedAt: checkedAt,
                httpStatus: outcome.httpStatus ?? null,
                reason: outcome.reason ?? null,
            },
        };
    }

    if (outcome.type === 'missing') {
        if (outcome.variantCoverage === 'truncated') {
            return {
                ...common,
                availability: 'truncated',
                event: 'truncated',
                reason: 'variant_absent_at_response_cap',
                consecutiveMissingChecks: 0,
                baselinePreserved: true,
                next: {
                    kind: 'non_definitive',
                    absenceStep: 0,
                    availability: 'truncated',
                    observedAt: checkedAt,
                    reason: 'variant_absent_at_response_cap',
                },
                limitations: unique([...common.limitations, 'missing_variant_is_unknown_not_sold_out']),
            };
        }
        if (previous?.availability === 'removed' && !previous.pendingAbsence) {
            return {
                ...common,
                availability: 'removed',
                event: 'unchanged',
                reason: 'still_absent',
                removalConfirmed: true,
                consecutiveMissingChecks: 2,
                baselinePreserved: false,
                next: carriedRemoval(previous, checkedAt),
            };
        }
        if (previous?.pendingAbsence) {
            return {
                ...common,
                availability: 'removed',
                event: 'removal_confirmed',
                reason: 'absent_on_two_complete_reads',
                removalConfirmed: true,
                consecutiveMissingChecks: 2,
                baselinePreserved: false,
                changes: ['removal'],
                next: carriedRemoval(previous, checkedAt),
            };
        }
        return {
            ...common,
            availability: 'variant_not_found',
            event: 'variant_not_found',
            reason: 'absent_from_complete_document',
            consecutiveMissingChecks: 1,
            baselinePreserved: Boolean(previous?.availability),
            next: {
                kind: 'pending_absence',
                absenceStep: 1,
                availability: null,
                observedAt: checkedAt,
            },
            limitations: unique([...common.limitations, 'missing_variant_is_unknown_not_sold_out']),
        };
    }

    const price = parsePriceMinor(outcome.price);
    const compareAt = parsePriceMinor(outcome.compareAtPrice);
    if (typeof outcome.available !== 'boolean') {
        return {
            ...common,
            availability: 'unknown',
            event: 'unknown',
            reason: 'available_not_boolean',
            variantTitle: outcome.variantTitle ?? null,
            priceMinor: price.priceStatus === 'integer' ? price.priceMinor : null,
            priceStatus: price.priceStatus,
            compareAtPriceMinor: compareAt.priceStatus === 'integer' ? compareAt.priceMinor : null,
            baselinePreserved: true,
            next: {
                kind: 'non_definitive',
                absenceStep: 0,
                availability: 'unknown',
                observedAt: checkedAt,
                reason: 'available_not_boolean',
            },
            limitations: unique([...common.limitations, 'availability_unknown']),
        };
    }

    const availability = outcome.available ? 'in_stock' : 'out_of_stock';
    const currency = outcome.currency ?? { currency: null, currencyStatus: 'unknown' };
    const next = {
        kind: 'definitive',
        absenceStep: 0,
        availability,
        observedAvailable: outcome.available,
        priceMinor: price.priceMinor,
        priceStatus: price.priceStatus,
        currency: currency.currency,
        currencyStatus: currency.currencyStatus,
        observedAt: checkedAt,
        productId: outcome.productId ?? null,
        variantTitle: outcome.variantTitle ?? null,
    };
    const fields = {
        ...common,
        availability,
        variantTitle: outcome.variantTitle ?? null,
        productId: outcome.productId ?? null,
        priceMinor: price.priceMinor,
        priceStatus: price.priceStatus,
        compareAtPriceMinor: compareAt.priceStatus === 'integer' ? compareAt.priceMinor : null,
        currency: currency.currency,
        currencyStatus: currency.currencyStatus,
        currencySource: outcome.currencySource ?? null,
        consecutiveMissingChecks: 0,
        baselinePreserved: false,
        next,
        limitations: price.priceStatus === 'malformed'
            ? unique([...common.limitations, 'price_malformed'])
            : common.limitations,
    };
    if (currency.currencyStatus === 'malformed') fields.limitations = unique([...fields.limitations, 'currency_malformed']);
    if (currency.currencyStatus === 'unknown') fields.limitations = unique([...fields.limitations, 'currency_unknown']);

    if (!previous || previous.availability == null) {
        return { ...fields, event: 'initial_observation', changes: ['initial'], priceComparison: 'not_comparable', reason: null };
    }

    const money = compareMoney(previous, {
        currency: currency.currency,
        currencyStatus: currency.currencyStatus,
        priceMinor: price.priceMinor,
        priceStatus: price.priceStatus,
    });
    const changes = [];
    let event = 'unchanged';
    if (previous.availability !== availability) {
        event = 'availability_changed';
        changes.push('availability');
    }
    if (money.currencyChanged) {
        if (event === 'unchanged') event = 'currency_changed';
        changes.push('currency');
    } else if (money.priceChanged) {
        if (event === 'unchanged') event = 'price_changed';
        changes.push('price');
    } else if (money.priceIntegerUnconfirmed) {
        fields.limitations = unique([...fields.limitations, 'price_not_compared_currency_unknown']);
    }
    return {
        ...fields,
        event,
        changes,
        priceComparison: money.priceIntegerUnconfirmed ? 'not_confirmed_currency_unknown' : money.priceComparison,
        reason: null,
    };
}

function carriedRemoval(previous, checkedAt) {
    return {
        kind: 'definitive',
        absenceStep: 2,
        availability: 'removed',
        observedAvailable: null,
        priceMinor: previous?.priceMinor ?? null,
        priceStatus: previous?.priceStatus ?? 'absent',
        currency: previous?.currency ?? null,
        currencyStatus: previous?.currencyStatus ?? 'unknown',
        observedAt: checkedAt,
        productId: previous?.productId ?? null,
        variantTitle: previous?.variantTitle ?? null,
    };
}

export function isDefinitiveAvailability(availability) {
    return availability === 'in_stock'
        || availability === 'out_of_stock'
        || availability === 'variant_not_found'
        || availability === 'removed';
}

function unique(values) {
    return [...new Set(values)];
}
