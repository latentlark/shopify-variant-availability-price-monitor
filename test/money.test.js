import assert from 'node:assert/strict';
import test from 'node:test';
import { compareMoney, parseCurrency, parsePriceMinor } from '../src/money.js';

test('prices stay integers and malformed money is not coerced', () => {
    assert.deepEqual(parsePriceMinor(12900), { priceMinor: 12900, priceStatus: 'integer' });
    assert.deepEqual(parsePriceMinor(0), { priceMinor: 0, priceStatus: 'integer' });
    assert.deepEqual(parsePriceMinor(null), { priceMinor: null, priceStatus: 'absent' });
    for (const value of ['12.99', '12900', 12.5, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.1]) {
        assert.equal(parsePriceMinor(value).priceStatus, 'malformed', String(value));
        assert.equal(parsePriceMinor(value).priceMinor, null);
    }
});

test('currency is a three-letter code or unknown', () => {
    assert.deepEqual(parseCurrency('USD'), { currency: 'USD', currencyStatus: 'observed' });
    assert.equal(parseCurrency(undefined).currencyStatus, 'unknown');
    assert.equal(parseCurrency('usd').currencyStatus, 'malformed');
    assert.equal(parseCurrency('US').currencyStatus, 'malformed');
    assert.equal(parseCurrency('CAD ').currencyStatus, 'malformed');
});

test('a currency change is not compared as a price drop', () => {
    const comparison = compareMoney(
        { currency: 'USD', currencyStatus: 'observed', priceMinor: 5000, priceStatus: 'integer' },
        { currency: 'EUR', currencyStatus: 'observed', priceMinor: 1000, priceStatus: 'integer' },
    );
    assert.equal(comparison.currencyChanged, true);
    assert.equal(comparison.priceChanged, false);
    assert.equal(comparison.priceComparison, 'skipped_currency_changed');
});

test('unknown currency does not confirm a price change', () => {
    const comparison = compareMoney(
        { currency: null, currencyStatus: 'unknown', priceMinor: 5000, priceStatus: 'integer' },
        { currency: null, currencyStatus: 'unknown', priceMinor: 4000, priceStatus: 'integer' },
    );
    assert.equal(comparison.priceChanged, false);
    assert.equal(comparison.priceIntegerUnconfirmed, true);
});
