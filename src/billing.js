import { CHARGE_EVENT, LEDGER_KEY_PREFIX } from './constants.js';

export function createCharger({ chargeFn, store = null, runId, scope }) {
    const memory = new Set();
    const ledgerKey = `${LEDGER_KEY_PREFIX}${runId}`;

    return {
        async chargeProduct(productKey) {
            if (memory.has(productKey)) {
                return result(false, 'duplicate_suppressed', 0, false);
            }
            let ledger = null;
            if (store) {
                const existing = await store.get(ledgerKey);
                if (existing && existing.runId === runId && existing.scope === scope && existing.keys?.[productKey]) {
                    memory.add(productKey);
                    const status = existing.keys[productKey];
                    return result(status === 'charged', 'duplicate_suppressed', status === 'charged' ? 1 : 0, false);
                }
                ledger = existing && existing.runId === runId && existing.scope === scope
                    ? existing
                    : { runId, scope, keys: {} };
                ledger.keys[productKey] = 'pending';
                await store.set(ledgerKey, ledger);
            }
            memory.add(productKey);
            let chargedCount = 0;
            let eventChargeLimitReached = false;
            try {
                const response = await chargeFn({ eventName: CHARGE_EVENT, count: 1 });
                if (response?.notOnPlatform) {
                    if (ledger) {
                        ledger.keys[productKey] = 'not_on_platform';
                        await store.set(ledgerKey, ledger);
                    }
                    return result(false, 'not_on_platform', 0, false);
                }
                if (response?.pricingNotConfigured) {
                    if (ledger) {
                        ledger.keys[productKey] = 'pricing_not_configured';
                        await store.set(ledgerKey, ledger);
                    }
                    return result(false, 'pricing_not_configured', 0, false);
                }
                chargedCount = Number.isInteger(response?.chargedCount) ? response.chargedCount : 0;
                eventChargeLimitReached = Boolean(response?.eventChargeLimitReached);
            } catch (error) {
                if (ledger) {
                    ledger.keys[productKey] = 'failed';
                    await store.set(ledgerKey, ledger);
                }
                return { ...result(false, 'charge_failed', 0, false), error: error?.message || 'charge_failed' };
            }
            const charged = chargedCount >= 1;
            if (ledger) {
                ledger.keys[productKey] = charged ? 'charged' : 'rejected';
                await store.set(ledgerKey, ledger);
            }
            return result(
                charged,
                charged ? 'successful_product_check' : (eventChargeLimitReached ? 'charge_limit_reached' : 'charge_not_accepted'),
                chargedCount,
                eventChargeLimitReached,
            );
        },
    };
}

function result(charged, reason, chargedCount, eventChargeLimitReached) {
    return {
        charged,
        reason,
        eventName: CHARGE_EVENT,
        chargedCount,
        eventChargeLimitReached,
    };
}
