import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDatasetRows } from '../src/monitor.js';
import { snapshotKey } from '../src/state.js';
import { clock, jsonResponse, memoryStore, productDocument, ROBOTS_ALLOW_ALL, run, scriptedSite, variant } from './harness.js';

const variants = (available) => Array.from({length: 20}, (_, i) => variant({id: 100 + i, available, price: 1800 + i}));
const input = {watchlist: variants(true).map(v => ({productUrl: 'https://demo.shop.test/products/coat', variantId: String(v.id)}))};
const site = (available) => scriptedSite({
    '/robots.txt': ROBOTS_ALLOW_ALL,
    '/products/coat.js': jsonResponse(productDocument({variants: variants(available), currency: 'EUR'})),
});
const time = (n) => clock(Date.UTC(2026, 11, 30, n));

test('all 20 rows must be delivered before the snapshot can be committed', async () => {
    const store = memoryStore();
    let copies = [];
    const result = await run(input,{ store, clock: time(1), runId:'first',site:site(true),deliverRows:async rows=>{
        assert.equal(await store.get(snapshotKey('first')),null);
        assert.equal(rows.length,20);
        copies=structuredClone(rows);
    }});
    assert.equal(copies.length,20);
    assert.ok(copies.every(r=>r.baselineWrite==='pending' && Number.isInteger(r.requestsUsed)));
    assert.equal(result.summary.baselineWrite,'appended');
    assert.equal(result.summary.datasetRowsDelivered,20);
    assert.equal(Object.keys((await store.get(snapshotKey('first'))).variants).length,20);
});

test('an interrupted delivery does not consume stock-change alerts', async () => {
    const store=memoryStore();
    await run(input,{store,clock:time(1),runId:'first',site:site(true)});
    let delivered=0;
    await assert.rejects(run(input,{store,clock:time(2),runId:'broken',site:site(false),deliverRows:async rows=>{
        assert.ok(rows.every(r=>r.event==='availability_changed'));
        delivered=10;
        throw new Error('simulated partial dataset delivery');
    }}),/partial dataset delivery/);
    assert.equal(delivered,10);
    assert.equal(await store.get(snapshotKey('broken')),null);
    const next=await run(input,{store,clock:time(3),runId:'retry',site:site(false),deliverRows:async()=>{}});
    assert.equal(next.rows.length,20);
    assert.ok(next.rows.every(r=>r.event==='availability_changed'&&r.previousAvailability==='in_stock'));
});

test('no delivery callback replay on ambiguous complete write', async () => {
    const store=memoryStore();
    let calls=0;
    await assert.rejects(run(input,{store,clock:time(1),runId:'ambiguous',site:site(true),deliverRows:async rows=>{
        calls++;
        assert.equal(rows.length,20);
        throw new Error('write response lost');
    }}),/write response lost/);
    assert.equal(calls,1);
    assert.equal(await store.get(snapshotKey('ambiguous')),null);
});

test('100 full 20-variant watchlists preserve delivery order across failure positions', async () => {
    for (let i=0;i<100;i++) {
        const store=memoryStore();
        await run(input,{store,clock:time(1),runId:'first',site:site(true)});
        const failAt=i%20;
        let attempted=0;
        await assert.rejects(run(input,{store,clock:time(2),runId:'failed',site:site(false),deliverRows:async rows=>{
            for (const row of rows) {
                assert.equal(row.event,'availability_changed');
                attempted++;
                if (attempted===failAt+1) throw Error('fixture interruption');
            }
        }}),/fixture interruption/);
        assert.equal(attempted,failAt+1);
        assert.equal(await store.get(snapshotKey('failed')),null);
        const actual=[];
        const next=await run(input,{store,clock:time(3),runId:'next',site:site(false),deliverRows:async rows=>actual.push(...structuredClone(rows))});
        assert.equal(actual.length,20);
        assert.equal(new Set(actual.map(row=>row.variantId)).size,20);
        assert.ok(actual.every(row=>row.event==='availability_changed'));
        assert.equal(next.summary.datasetRowsDelivered,20);
    }
});


test('read-only reconciliation tolerates delayed visibility', async () => {
    const rows = [{productUrl:'https://fixture.invalid/products/a', variantId:'1', event:'initial_observation', availability:'in_stock'}];
    let reads=0;
    const waits=[];
    await verifyDatasetRows(rows,async limit=>{assert.equal(limit,2);return ++reads<3?[]:structuredClone(rows);},async ms=>waits.push(ms));
    assert.deepEqual(waits,[250,500]);
});

test('read-only reconciliation rejects a missing, duplicate or wrong variant row', async () => {
    const rows = [{productUrl:'https://fixture.invalid/products/a', variantId:'1', event:'initial_observation', availability:'in_stock'},
        {productUrl:'https://fixture.invalid/products/a', variantId:'2', event:'initial_observation', availability:'in_stock'}];
    for (const received of [[rows[0]], [rows[0],rows[0]], [...rows,rows[0]], [rows[0],{...rows[1], availability:'out_of_stock'}]]) {
        let reads=0;
        await assert.rejects(verifyDatasetRows(rows,async()=>{reads++;return received;},async()=>{}),/could not be reconciled/);
        assert.ok(reads<=6);
    }
});
