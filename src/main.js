import { Actor } from 'apify';
import { assertChargeEventConfigured } from './billing_config.js';
import { CHARGE_EVENT, RULE_VERSION, SNAPSHOT_PREFIX } from './constants.js';
import { FatalInputError } from './errors.js';
import { runMonitor } from './monitor.js';
import { createRealResolver, createRealTransport } from './net.js';

await Actor.init();
let exitCode = 0;
try {
    let pricing = null;
    try {
        pricing = Actor.getChargingManager().getPricingInfo();
    } catch (error) {
        throw new FatalInputError(
            `Pay-per-event pricing could not be read (${error instanceof Error ? error.message : 'unknown'}). No storefront request was sent and no event was charged.`,
        );
    }
    assertChargeEventConfigured(pricing);
    const input = (await Actor.getInput()) ?? {};
    const store = await openSnapshotStore();
    const result = await runMonitor(input, {
        env: process.env,
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => {
            setTimeout(resolve, ms);
        }),
        resolve: createRealResolver(),
        transport: createRealTransport(),
        store,
        chargeFn: async ({ eventName, count }) => {
            const charged = await Actor.charge({ eventName, count });
            return {
                chargedCount: charged?.chargedCount ?? 0,
                eventChargeLimitReached: Boolean(charged?.eventChargeLimitReached),
            };
        },
        log: {
            info: (message) => {
                console.log(message);
            },
            warn: (message) => {
                console.warn(message);
            },
        },
        runId: process.env.APIFY_ACTOR_RUN_ID || `local-${process.pid}`,
    });
    for (const row of result.rows) {
        await Actor.pushData(row);
    }
    await Actor.setValue('OUTPUT', result.summary);
} catch (error) {
    exitCode = 1;
    const message = error instanceof Error ? error.message : String(error);
    const fatal = error instanceof FatalInputError;
    try {
        await Actor.setValue('OUTPUT', {
            fatal: true,
            inputError: fatal,
            configurationError: fatal,
            message,
            details: fatal ? error.details ?? null : null,
            charged: false,
            productsCharged: 0,
            ruleVersion: RULE_VERSION,
            chargeEvent: CHARGE_EVENT,
            countryEmulation: false,
            proxyUsed: false,
            notificationsSent: false,
            finishedAt: new Date().toISOString(),
        });
    } catch {
        // A storage failure should not hide the original error.
    }
    console.error(JSON.stringify({ fatal: true, message }));
} finally {
    await Actor.exit({ exitCode });
}

async function openSnapshotStore() {
    const taskId = process.env.APIFY_ACTOR_TASK_ID;
    if (typeof taskId === 'string' && taskId.trim()) {
        const safeId = taskId.trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
        const named = await Actor.openKeyValueStore(`shopify-variant-snapshots-${safeId}`);
        return {
            async get(key) {
                return named.getValue(key);
            },
            async set(key, value) {
                await named.setValue(key, value);
            },
            async listKeys() {
                const keys = [];
                try {
                    await named.forEachKey(async (key) => {
                        keys.push(key);
                        if (keys.length > 50) {
                            const error = new Error('snapshot cap');
                            error.code = 'SNAPSHOT_CAP';
                            throw error;
                        }
                    }, { prefix: SNAPSHOT_PREFIX });
                } catch (error) {
                    if (error?.code === 'SNAPSHOT_CAP') return { keys, truncated: true };
                    throw error;
                }
                return { keys, truncated: false };
            },
        };
    }
    return {
        async get(key) {
            return Actor.getValue(key);
        },
        async set(key, value) {
            await Actor.setValue(key, value);
        },
        async listKeys() {
            return [];
        },
    };
}
