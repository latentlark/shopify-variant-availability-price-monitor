import { RULE_VERSION, SCHEMA_VERSION, SNAPSHOT_PREFIX } from './constants.js';

const DEFINITIVE_AVAILABILITY = new Set(['in_stock', 'out_of_stock', 'removed']);

export function snapshotKey(runId) {
    if (typeof runId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(runId)) {
        throw new Error('invalid run id for snapshot key');
    }
    return `${SNAPSHOT_PREFIX}${runId}`;
}

export function compareSnapshots(left, right) {
    if (left.startedAt !== right.startedAt) return left.startedAt < right.startedAt ? -1 : 1;
    if (left.completedAt !== right.completedAt) return left.completedAt < right.completedAt ? -1 : 1;
    if (left.runId === right.runId) return 0;
    return left.runId < right.runId ? -1 : 1;
}

export function snapshotRejection(snapshot, scope) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return 'invalid_snapshot';
    if (snapshot.schemaVersion !== SCHEMA_VERSION) return 'schema';
    if (snapshot.status !== 'complete') return 'incomplete';
    if (snapshot.scope !== scope) return 'scope_mismatch';
    if (typeof snapshot.runId !== 'string' || typeof snapshot.startedAt !== 'string' || typeof snapshot.completedAt !== 'string') {
        return 'invalid_snapshot';
    }
    if (!snapshot.variants || typeof snapshot.variants !== 'object' || Array.isArray(snapshot.variants)) return 'invalid_snapshot';
    return null;
}

export function eligibleSnapshots(snapshots, { scope, startedAt }) {
    return snapshots
        .filter((snapshot) => snapshotRejection(snapshot, scope) === null && snapshot.startedAt < startedAt)
        .sort(compareSnapshots);
}

export function emptyFoldedVariant() {
    return {
        availability: null,
        priceMinor: null,
        priceStatus: 'absent',
        currency: null,
        currencyStatus: 'unknown',
        observedAt: null,
        productId: null,
        variantTitle: null,
        pendingAbsence: false,
        consecutiveMissing: 0,
    };
}

/**
 * Fold immutable records in time order. A non-definitive record cannot replace
 * availability or price, and two first-miss records cannot become a removal.
 */
export function foldSnapshots(snapshots) {
    const state = new Map();
    for (const snapshot of snapshots) {
        for (const [key, record] of Object.entries(snapshot.variants || {})) {
            if (!record || typeof record !== 'object') continue;
            if (record.variantKey && record.variantKey !== key) continue;
            const current = state.get(key) ?? emptyFoldedVariant();
            if (record.kind === 'definitive' && DEFINITIVE_AVAILABILITY.has(record.availability)) {
                if (record.availability === 'out_of_stock' && record.observedAvailable !== false) continue;
                state.set(key, {
                    availability: record.availability,
                    priceMinor: record.priceStatus === 'integer' ? record.priceMinor : null,
                    priceStatus: record.priceStatus === 'integer' ? 'integer' : 'absent',
                    currency: record.currencyStatus === 'observed' ? record.currency : null,
                    currencyStatus: record.currencyStatus === 'observed' ? 'observed' : 'unknown',
                    observedAt: record.observedAt ?? null,
                    productId: record.productId ?? null,
                    variantTitle: record.variantTitle ?? null,
                    pendingAbsence: false,
                    consecutiveMissing: 0,
                });
            } else if (record.kind === 'pending_absence' && record.absenceStep === 1) {
                state.set(key, {
                    ...current,
                    pendingAbsence: true,
                    consecutiveMissing: 1,
                });
            } else if (record.kind === 'non_definitive') {
                state.set(key, {
                    ...current,
                    pendingAbsence: false,
                    consecutiveMissing: 0,
                });
            }
        }
    }
    return state;
}

export function normalizePreviousInput(value, scope) {
    if (value == null) return { snapshots: [], rejections: [] };
    const list = Array.isArray(value) ? value : [value];
    const snapshots = [];
    const rejections = [];
    list.forEach((snapshot, index) => {
        const reason = snapshotRejection(snapshot, scope);
        if (reason) rejections.push({ index, reason });
        else snapshots.push(snapshot);
    });
    return { snapshots, rejections };
}

export async function loadSnapshotHistory(store, { scope, startedAt, previousSnapshot, maxSnapshots = 50 }) {
    const listed = store?.listKeys ? await store.listKeys() : [];
    const keys = (Array.isArray(listed) ? listed : listed?.keys || []).filter((key) => String(key).startsWith(SNAPSHOT_PREFIX));
    const explicit = normalizePreviousInput(previousSnapshot, scope);
    if (keys.length > maxSnapshots) {
        return {
            folded: foldSnapshots(eligibleSnapshots(explicit.snapshots, { scope, startedAt })),
            trusted: explicit.snapshots.length > 0,
            truncated: true,
            rejections: explicit.rejections,
            usedStore: false,
        };
    }
    const stored = [];
    for (const key of keys) {
        const snapshot = await store.get(key);
        if (snapshot) stored.push(snapshot);
    }
    const combined = dedupeByRunId([...stored, ...explicit.snapshots]);
    return {
        folded: foldSnapshots(eligibleSnapshots(combined, { scope, startedAt })),
        trusted: true,
        truncated: false,
        rejections: explicit.rejections,
        usedStore: stored.length > 0,
    };
}

export async function appendSnapshot(store, snapshot) {
    const key = snapshotKey(snapshot.runId);
    const existing = await store.get(key);
    if (existing) return { written: false, reason: 'snapshot_already_exists', key };
    for (const record of Object.values(snapshot.variants || {})) {
        if (record?.kind === 'definitive' && record.availability === 'out_of_stock' && record.observedAvailable !== false) {
            throw new Error('refusing to store a sellout without observed available:false');
        }
    }
    await store.set(key, snapshot);
    return { written: true, reason: 'appended', key };
}

export function buildSnapshot({ scope, runId, startedAt, completedAt, variants }) {
    return {
        schemaVersion: SCHEMA_VERSION,
        ruleVersion: RULE_VERSION,
        recordType: 'run_snapshot',
        status: 'complete',
        scope,
        runId,
        startedAt,
        completedAt,
        variants,
    };
}

function dedupeByRunId(snapshots) {
    const byId = new Map();
    for (const snapshot of snapshots) {
        if (!byId.has(snapshot.runId)) byId.set(snapshot.runId, snapshot);
    }
    return [...byId.values()];
}
