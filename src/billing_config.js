import { CHARGE_EVENT } from './constants.js';
import { FatalInputError } from './errors.js';

/**
 * Refuse to fetch or charge until Console pay-per-event lists this event.
 * The numeric price is not checked here; $0.005 is only the proposal.
 */
export function assertChargeEventConfigured(pricing) {
    const prices = pricing?.perEventPrices;
    const configured = pricing?.isPayPerEvent === true
        && prices
        && typeof prices === 'object'
        && typeof prices[CHARGE_EVENT] === 'number'
        && Number.isFinite(prices[CHARGE_EVENT])
        && prices[CHARGE_EVENT] >= 0;
    if (!configured) {
        throw new FatalInputError(
            `Pay-per-event event ${CHARGE_EVENT} is not configured. No storefront request was sent and no event was charged. Add that event in the Apify Console price list before running. The proposed price is $0.005; platform cost has not been measured.`,
        );
    }
    return { eventName: CHARGE_EVENT, configuredPriceUsd: prices[CHARGE_EVENT] };
}
