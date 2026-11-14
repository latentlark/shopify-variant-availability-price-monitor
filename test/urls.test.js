import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeVariantId, parseProductUrl } from '../src/urls.js';

test('product URLs keep the handle and drop the query', () => {
    const parsed = parseProductUrl('https://Demo.Shop.TEST/products/Red-Coat.js?variant=5#size');
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.hostname, 'demo.shop.test');
    assert.equal(parsed.handle, 'red-coat');
    assert.equal(parsed.productPath, '/products/red-coat.js');
    assert.equal(parsed.locale, null);
});

test('locale prefixes are preserved', () => {
    const parsed = parseProductUrl('https://demo.shop.test/en-ca/products/red-coat');
    assert.equal(parsed.locale, 'en-ca');
    assert.equal(parsed.productPath, '/en-ca/products/red-coat.js');
});

test('credential, insecure, port, and private URLs are rejected', () => {
    for (const url of [
        'http://demo.shop.test/products/coat',
        'https://user:pass@demo.shop.test/products/coat',
        'https://demo.shop.test:8443/products/coat',
        'https://127.0.0.1/products/coat',
        'https://localhost/products/coat',
        'https://demo.shop.test/cart.js',
        'https://demo.shop.test/products/../coat',
        'file:///products/coat',
        'https://demo.shop.test/collections/all',
    ]) {
        assert.ok(parseProductUrl(url).error, url);
    }
});

test('variant IDs stay strings', () => {
    assert.equal(normalizeVariantId('39576998346841'), '39576998346841');
    assert.equal(normalizeVariantId(794864229), '794864229');
    assert.equal(normalizeVariantId(1.5), null);
    assert.equal(normalizeVariantId('0123'), null);
    assert.equal(normalizeVariantId(Number.MAX_SAFE_INTEGER + 2), null);
});
