import assert from 'node:assert/strict';
import test from 'node:test';
import { createBudget, createPinnedFetcher, parseRetryAfter } from '../src/http.js';
import { clock } from './harness.js';

function fetcher({ transport, resolve, budgetLimit = 12, deadlineMs, time, allow = async () => true, sleep }) {
    const budget = createBudget(budgetLimit);
    const usedTime = time ?? clock();
    return {
        budget,
        time: usedTime,
        client: createPinnedFetcher({
            resolve,
            transport,
            now: usedTime.now,
            sleep: sleep ?? usedTime.sleep,
            budget,
            deadlineMs: deadlineMs ?? usedTime.now() + 60_000,
            allow,
        }),
    };
}

test('redirects and retries count and private redirect targets are not connected', async () => {
    const calls = [];
    const { client, budget } = fetcher({
        resolve: async () => [{ address: '1.1.1.1', family: 4 }],
        transport: async (args) => {
            calls.push(args.path);
            if (args.path === '/products/coat.js' && calls.length === 1) {
                return { status: 302, headers: { location: 'https://127.0.0.1/products/coat.js' }, body: '' };
            }
            return { status: 200, headers: {}, body: '{}' };
        },
    });
    const result = await client.fetch('https://demo.shop.test/products/coat.js');
    assert.equal(result.blocked, true);
    assert.equal(calls.length, 1);
    assert.equal(budget.used, 1);
});

test('a public redirect is followed and both hops count', async () => {
    const calls = [];
    const { client, budget } = fetcher({
        resolve: async () => [{ address: '1.1.1.1', family: 4 }],
        transport: async (args) => {
            calls.push(`${args.address}${args.path}`);
            if (calls.length === 1) return { status: 301, headers: { location: '/products/coat.js' }, body: '' };
            return { status: 200, headers: { 'content-type': 'text/javascript' }, body: '{"ok":true}' };
        },
    });
    const result = await client.fetch('https://demo.shop.test/products/old.js');
    assert.equal(result.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(budget.used, 2);
    assert.equal(calls[0].startsWith('1.1.1.1'), true);
});

test('Retry-After within the bound retries once and a long Retry-After does not', async () => {
    const time = clock();
    let calls = 0;
    const bounded = fetcher({
        time,
        resolve: async () => [{ address: '1.1.1.1', family: 4 }],
        transport: async () => {
            calls += 1;
            if (calls === 1) return { status: 429, headers: { 'retry-after': '1' }, body: '' };
            return { status: 200, headers: {}, body: '{}' };
        },
    });
    const ok = await bounded.client.fetch('https://demo.shop.test/products/coat.js');
    assert.equal(ok.status, 200);
    assert.equal(calls, 2);
    assert.equal(bounded.budget.used, 2);

    let longCalls = 0;
    const blocked = fetcher({
        resolve: async () => [{ address: '1.1.1.1', family: 4 }],
        transport: async () => {
            longCalls += 1;
            return { status: 429, headers: { 'retry-after': '30' }, body: '' };
        },
    });
    const limited = await blocked.client.fetch('https://demo.shop.test/products/coat.js');
    assert.equal(limited.reason, 'rate_limited');
    assert.equal(longCalls, 1);
    assert.equal(blocked.budget.used, 1);
});

test('request budget includes the retry and stops before the next send', async () => {
    let calls = 0;
    const { client, budget } = fetcher({
        budgetLimit: 1,
        resolve: async () => [{ address: '1.1.1.1', family: 4 }],
        transport: async () => {
            calls += 1;
            return { status: 503, headers: {}, body: '' };
        },
    });
    const result = await client.fetch('https://demo.shop.test/products/coat.js');
    assert.equal(calls, 1);
    assert.equal(budget.used, 1);
    assert.equal(result.reason, 'request_budget_exhausted');
});

test('DNS rebinding to a private address on retry does not connect', async () => {
    let lookups = 0;
    const calls = [];
    const { client } = fetcher({
        resolve: async () => {
            lookups += 1;
            return lookups === 1
                ? [{ address: '1.1.1.1', family: 4 }]
                : [{ address: '127.0.0.1', family: 4 }];
        },
        transport: async (args) => {
            calls.push(args.address);
            const error = new Error('reset');
            error.code = 'ECONNRESET';
            throw error;
        },
    });
    const result = await client.fetch('https://demo.shop.test/products/coat.js');
    assert.equal(calls.length, 1);
    assert.equal(calls[0], '1.1.1.1');
    assert.equal(result.blocked, true);
    assert.equal(result.reason, 'private_address');
});

test('credential and non-https URLs do not resolve or connect', async () => {
    let looked = 0;
    const { client } = fetcher({
        resolve: async () => {
            looked += 1;
            return [{ address: '1.1.1.1', family: 4 }];
        },
        transport: async () => {
            throw new Error('should not connect');
        },
    });
    const credentialed = await client.fetch('https://user:secret@demo.shop.test/products/coat.js');
    const insecure = await client.fetch('http://demo.shop.test/products/coat.js');
    assert.equal(credentialed.reason, 'credentials');
    assert.equal(insecure.reason, 'protocol');
    assert.equal(looked, 0);
});

test('the same host waits one second between request starts', async () => {
    const time = clock();
    const stamps = [];
    const { client } = fetcher({
        time,
        resolve: async () => [{ address: '1.1.1.1', family: 4 }],
        transport: async () => {
            stamps.push(time.now());
            return { status: 200, headers: {}, body: '' };
        },
    });
    await client.fetch('https://demo.shop.test/robots.txt');
    await client.fetch('https://demo.shop.test/products/coat.js');
    assert.equal(stamps[1] - stamps[0], 1000);
});

test('a deadline stops the next request without sending it', async () => {
    const time = clock();
    const start = time.now();
    let calls = 0;
    const { client } = fetcher({
        time,
        deadlineMs: start + 500,
        resolve: async () => [{ address: '1.1.1.1', family: 4 }],
        transport: async () => {
            calls += 1;
            return { status: 200, headers: {}, body: '' };
        },
    });
    const first = await client.fetch('https://demo.shop.test/robots.txt');
    const second = await client.fetch('https://demo.shop.test/products/coat.js');
    assert.equal(first.status, 200);
    assert.equal(second.reason, 'timeout');
    assert.equal(calls, 1);
});

test('parseRetryAfter accepts seconds and HTTP dates', () => {
    assert.equal(parseRetryAfter('2', 0), 2000);
    assert.equal(parseRetryAfter(new Date(5_000).toUTCString(), 1_000), 4_000);
    assert.equal(parseRetryAfter('soon', 0), null);
});
