import assert from 'node:assert/strict';
import test from 'node:test';
import { createCharger } from '../src/billing.js';
import { assertChargeEventConfigured } from '../src/billing_config.js';
import { CHARGE_EVENT } from '../src/constants.js';
import { FatalInputError } from '../src/errors.js';
import { memoryStore } from './harness.js';

test('a missing pay-per-event configuration fails before any charge', () => {
    assert.throws(() => assertChargeEventConfigured(null), FatalInputError);
    assert.throws(() => assertChargeEventConfigured({ isPayPerEvent: false, perEventPrices: {} }), FatalInputError);
    assert.throws(() => assertChargeEventConfigured({ isPayPerEvent: true, perEventPrices: {} }), FatalInputError);
    const configured = assertChargeEventConfigured({
        isPayPerEvent: true,
        perEventPrices: { [CHARGE_EVENT]: 0.005 },
    });
    assert.equal(configured.eventName, CHARGE_EVENT);
    assert.equal(configured.configuredPriceUsd, 0.005);
});

test('one product is charged once even if the charger is asked twice', async () => {
    const calls = [];
    const charger = createCharger({
        store: memoryStore(),
        runId: 'run-1',
        scope: 'task:task-1',
        chargeFn: async (options) => {
            calls.push(options);
            return { chargedCount: 1, eventChargeLimitReached: false };
        },
    });
    const first = await charger.chargeProduct('https://demo.shop.test|coat');
    const second = await charger.chargeProduct('https://demo.shop.test|coat');
    assert.equal(first.charged, true);
    assert.equal(first.reason, 'successful_product_check');
    assert.equal(first.eventName, CHARGE_EVENT);
    assert.equal(second.charged, false);
    assert.equal(second.reason, 'duplicate_suppressed');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].count, 1);
});

test('a refused charge is not retried and does not look successful', async () => {
    const calls = [];
    const charger = createCharger({
        store: memoryStore(),
        runId: 'run-1',
        scope: 'task:task-1',
        chargeFn: async () => {
            calls.push(1);
            return { chargedCount: 0, eventChargeLimitReached: true };
        },
    });
    const first = await charger.chargeProduct('product-a');
    const second = await charger.chargeProduct('product-a');
    assert.equal(first.charged, false);
    assert.equal(first.reason, 'charge_limit_reached');
    assert.equal(second.reason, 'duplicate_suppressed');
    assert.equal(calls.length, 1);
});

test('a pending ledger from the same run is not charged again', async () => {
    const store = memoryStore({
        'CHARGE_LEDGER_run-1': { runId: 'run-1', scope: 'task:task-1', keys: { 'product-a': 'pending' } },
    });
    let calls = 0;
    const charger = createCharger({
        store,
        runId: 'run-1',
        scope: 'task:task-1',
        chargeFn: async () => {
            calls += 1;
            return { chargedCount: 1, eventChargeLimitReached: false };
        },
    });
    const result = await charger.chargeProduct('product-a');
    assert.equal(result.charged, false);
    assert.equal(calls, 0);
});

test('a zero count without the limit flag is not treated as a spending stop', async () => {
    const charger = createCharger({
        runId: 'run-1',
        scope: 'task:task-1',
        chargeFn: async () => ({ chargedCount: 0, eventChargeLimitReached: false }),
    });
    const result = await charger.chargeProduct('product-a');
    assert.equal(result.charged, false);
    assert.equal(result.reason, 'charge_not_accepted');
    assert.equal(result.eventChargeLimitReached, false);
});

test('local runs can decline platform billing without stopping the check', async () => {
    const charger = createCharger({
        runId: 'local-1',
        scope: 'local:default',
        chargeFn: async () => ({ chargedCount: 0, eventChargeLimitReached: false, notOnPlatform: true }),
    });
    const result = await charger.chargeProduct('product-a');
    assert.equal(result.charged, false);
    assert.equal(result.reason, 'not_on_platform');
    assert.equal(result.eventChargeLimitReached, false);
});
