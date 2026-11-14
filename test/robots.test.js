import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { crawlDelayBlocks, parseRobots, pathAllowed } from '../src/robots.js';

const dawn = readFileSync(new URL('./fixtures/dawn-robots.txt', import.meta.url), 'utf8');

test('Dawn demo robots allow product JSON and disallow cart.js', () => {
    const parsed = parseRobots(dawn);
    assert.equal(pathAllowed(parsed.rules, '/products/thelma-sandal.js'), true);
    assert.equal(pathAllowed(parsed.rules, '/products/thelma-sandal'), true);
    assert.equal(pathAllowed(parsed.rules, '/cart.js'), false);
    assert.equal(pathAllowed(parsed.rules, '/en-fr/cart.js'), false);
    assert.equal(pathAllowed(parsed.rules, '/recommendations/products.json'), false);
    assert.equal(pathAllowed(parsed.rules, '/checkout'), false);
    assert.equal(crawlDelayBlocks(parsed.crawlDelayMs), false);
});

test('longest rule wins and Allow beats an equal Disallow', () => {
    const parsed = parseRobots('User-agent: *\nDisallow: /\nAllow: /products/\n');
    assert.equal(pathAllowed(parsed.rules, '/products/coat.js'), true);
    assert.equal(pathAllowed(parsed.rules, '/cart.js'), false);
});

test('a crawl delay above the run budget blocks the host', () => {
    const parsed = parseRobots('User-agent: *\nCrawl-delay: 30\n');
    assert.equal(crawlDelayBlocks(parsed.crawlDelayMs), true);
});
