import assert from 'node:assert/strict';
import test from 'node:test';
import { appendSnapshot, buildSnapshot, eligibleSnapshots, foldSnapshots, snapshotKey } from '../src/state.js';
import { memoryStore } from './harness.js';

const scope = 'task:task-1';
const variantKey = 'https://demo.shop.test||coat|794864229';

function record(overrides) {
    return {
        kind: 'definitive',
        absenceStep: 0,
        availability: 'in_stock',
        observedAvailable: true,
        priceMinor: 12900,
        priceStatus: 'integer',
        currency: null,
        currencyStatus: 'unknown',
        observedAt: '2026-11-08T15:00:01.000Z',
        ...overrides,
    };
}

function snapshot(runId, startedAt, completedAt, variantRecord) {
    return buildSnapshot({
        scope,
        runId,
        startedAt,
        completedAt,
        variants: { [variantKey]: variantRecord },
    });
}

test('a non-definitive record cannot replace availability or create a sellout', () => {
    const history = [
        snapshot('run-a', '2026-11-08T15:00:00.000Z', '2026-11-08T15:00:02.000Z', record({})),
        snapshot('run-b', '2026-11-08T16:00:00.000Z', '2026-11-08T16:00:02.000Z', record({
            kind: 'non_definitive',
            availability: 'out_of_stock',
            observedAvailable: false,
            priceMinor: 1,
        })),
    ];
    const folded = foldSnapshots(eligibleSnapshots(history, { scope, startedAt: '2026-11-08T17:00:00.000Z' }));
    assert.equal(folded.get(variantKey).availability, 'in_stock');
    assert.equal(folded.get(variantKey).priceMinor, 12900);
});

test('two overlapping first misses do not become a removal', () => {
    const history = [
        snapshot('run-a', '2026-11-08T15:00:00.000Z', '2026-11-08T15:00:02.000Z', record({})),
        snapshot('run-b', '2026-11-08T16:00:00.000Z', '2026-11-08T16:00:03.000Z', record({
            kind: 'pending_absence',
            absenceStep: 1,
            availability: null,
            observedAvailable: null,
        })),
        snapshot('run-c', '2026-11-08T16:00:00.000Z', '2026-11-08T16:00:04.000Z', record({
            kind: 'pending_absence',
            absenceStep: 1,
            availability: null,
            observedAvailable: null,
        })),
    ];
    const folded = foldSnapshots(eligibleSnapshots(history, { scope, startedAt: '2026-11-08T17:00:00.000Z' }));
    assert.equal(folded.get(variantKey).availability, 'in_stock');
    assert.equal(folded.get(variantKey).pendingAbsence, true);
    assert.notEqual(folded.get(variantKey).availability, 'removed');
    assert.notEqual(folded.get(variantKey).availability, 'out_of_stock');
});

test('a different scope and a different variant key are not folded together', () => {
    const other = buildSnapshot({
        scope: 'task:other',
        runId: 'run-other',
        startedAt: '2026-11-08T15:00:00.000Z',
        completedAt: '2026-11-08T15:00:02.000Z',
        variants: {
            [variantKey]: record({ availability: 'out_of_stock', observedAvailable: false, currency: 'EUR', currencyStatus: 'observed' }),
        },
    });
    const english = snapshot('run-en', '2026-11-08T15:00:00.000Z', '2026-11-08T15:00:02.000Z', record({
        currency: 'USD',
        currencyStatus: 'observed',
    }));
    english.variants['https://demo.shop.test|en|coat|794864229'] = record({ currency: 'EUR', currencyStatus: 'observed', priceMinor: 1 });
    const folded = foldSnapshots(eligibleSnapshots([other, english], { scope, startedAt: '2026-11-08T18:00:00.000Z' }));
    assert.equal(folded.has(variantKey), true);
    assert.equal(folded.get(variantKey).currency, 'USD');
    assert.equal(folded.get('https://demo.shop.test|en|coat|794864229').priceMinor, 1);
    assert.equal(folded.get(variantKey).availability, 'in_stock');
});

test('appending a new snapshot does not overwrite an existing key', async () => {
    const original = snapshot('run-a', '2026-11-08T15:00:00.000Z', '2026-11-08T15:00:02.000Z', record({}));
    const store = memoryStore({ [snapshotKey('run-a')]: original });
    const before = structuredClone(store.dump()[snapshotKey('run-a')]);
    store.sets.length = 0;
    const again = await appendSnapshot(store, snapshot(
        'run-a',
        '2026-11-08T16:00:00.000Z',
        '2026-11-08T16:00:02.000Z',
        record({ availability: 'out_of_stock', observedAvailable: false }),
    ));
    assert.equal(again.written, false);
    assert.equal(again.reason, 'snapshot_already_exists');
    assert.deepEqual(store.dump()[snapshotKey('run-a')], before);
    assert.equal(store.sets.includes(snapshotKey('run-a')), false);
    const created = await appendSnapshot(store, snapshot(
        'run-b',
        '2026-11-08T16:00:00.000Z',
        '2026-11-08T16:00:02.000Z',
        record({ availability: 'out_of_stock', observedAvailable: false }),
    ));
    assert.equal(created.written, true);
    assert.equal(store.dump()[snapshotKey('run-a')].variants[variantKey].availability, 'in_stock');
});

test('a sellout record without observed available false is refused', async () => {
    const store = memoryStore();
    await assert.rejects(() => appendSnapshot(store, snapshot(
        'run-b',
        '2026-11-08T16:00:00.000Z',
        '2026-11-08T16:00:02.000Z',
        record({ availability: 'out_of_stock', observedAvailable: null }),
    )));
    assert.equal(store.dump()[snapshotKey('run-b')], undefined);
});
