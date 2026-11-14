const CURRENCY = /^[A-Z]{3}$/;

export function parsePriceMinor(value) {
    if (value === null || value === undefined) {
        return { priceMinor: null, priceStatus: 'absent' };
    }
    if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isSafeInteger(value) || value < 0) {
        return { priceMinor: null, priceStatus: 'malformed' };
    }
    return { priceMinor: value, priceStatus: 'integer' };
}

export function parseCurrency(value) {
    if (value === null || value === undefined || value === '') {
        return { currency: null, currencyStatus: 'unknown' };
    }
    if (typeof value !== 'string' || !CURRENCY.test(value)) {
        return { currency: null, currencyStatus: 'malformed' };
    }
    return { currency: value, currencyStatus: 'observed' };
}

export function compareMoney(previous, next) {
    const currencyChanged = previous.currencyStatus === 'observed'
        && next.currencyStatus === 'observed'
        && previous.currency !== next.currency;
    if (currencyChanged) {
        return { priceComparison: 'skipped_currency_changed', priceChanged: false, currencyChanged: true };
    }
    const bothKnown = previous.currencyStatus === 'observed' && next.currencyStatus === 'observed';
    const bothIntegers = previous.priceStatus === 'integer' && next.priceStatus === 'integer';
    if (!bothKnown || !bothIntegers) {
        const integerMoved = bothIntegers && previous.priceMinor !== next.priceMinor;
        return {
            priceComparison: integerMoved ? 'unconfirmed_currency_unknown' : 'not_comparable',
            priceChanged: false,
            currencyChanged: false,
            priceIntegerUnconfirmed: integerMoved,
        };
    }
    return {
        priceComparison: previous.priceMinor === next.priceMinor ? 'same' : 'changed',
        priceChanged: previous.priceMinor !== next.priceMinor,
        currencyChanged: false,
        priceIntegerUnconfirmed: false,
    };
}
