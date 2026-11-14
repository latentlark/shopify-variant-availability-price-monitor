import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CHARGE_EVENT, HARD_LIMITS, ROW_KEYS } from '../src/constants.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('actor config keeps the hard caps and does not install a browser', () => {
    const actor = JSON.parse(read('../.actor/actor.json'));
    const docker = read('../Dockerfile');
    const pkg = JSON.parse(read('../package.json'));
    assert.equal(actor.defaultMemoryMbytes, HARD_LIMITS.memoryMbytes);
    assert.equal(actor.maxMemoryMbytes, HARD_LIMITS.memoryMbytes);
    assert.match(docker, /apify\/actor-node:22-slim/);
    assert.doesNotMatch(docker, /playwright|puppeteer|crawlee|chrome/i);
    assert.equal(pkg.dependencies.apify, '3.7.2');
    assert.equal(pkg.dependencies.crawlee, undefined);
    assert.equal(Object.keys(pkg.dependencies).length, 1);
    const main = read('../src/main.js');
    const constants = read('../src/constants.js');
    assert.match(main, /Actor\.charge\(/);
    assert.match(constants, new RegExp(CHARGE_EVENT));
    assert.doesNotMatch(read('../src/monitor.js'), /useApifyProxy:\s*true/);
});

test('dataset fields match the row contract', () => {
    const schema = JSON.parse(read('../.actor/dataset_schema.json'));
    assert.deepEqual(schema.fields.required, [...ROW_KEYS]);
    assert.deepEqual(Object.keys(schema.fields.properties), [...ROW_KEYS]);
});
