import { runMonitor } from '../src/monitor.js';

export function memoryStore(seed = {}) {
    const data = new Map(Object.entries(structuredClone(seed)));
    const sets = [];
    return {
        sets,
        async get(key) {
            const value = data.get(key);
            return value === undefined ? null : structuredClone(value);
        },
        async set(key, value) {
            sets.push(key);
            data.set(key, structuredClone(value));
        },
        async listKeys() {
            return [...data.keys()];
        },
        dump() {
            return structuredClone(Object.fromEntries(data));
        },
    };
}

export function clock(start = Date.UTC(2026, 10, 8, 16, 0, 0)) {
    let time = start;
    return {
        now: () => time,
        async sleep(ms) {
            time += ms;
        },
        advance(ms) {
            time += ms;
        },
    };
}

export const ROBOTS_NO_CART = {
    status: 200,
    headers: { 'content-type': 'text/plain' },
    body: 'User-agent: *\nAllow: /\nDisallow: /cart.js\nDisallow: /*/cart.js\n',
};

export const ROBOTS_ALLOW_ALL = {
    status: 200,
    headers: { 'content-type': 'text/plain' },
    body: 'User-agent: *\nAllow: /\n',
};

export function productDocument({ id = 11, handle = 'coat', variants, currency }) {
    const doc = { id, title: 'Coat', handle, variants };
    if (currency !== undefined) doc.currency = currency;
    return doc;
}

export function variant({ id, available = true, price = 12900, title = 'Small', inventoryQuantity = 7 }) {
    return {
        id: Number(id),
        title,
        available,
        price,
        compare_at_price: null,
        inventory_quantity: inventoryQuantity,
    };
}

export function jsonResponse(body, status = 200, headers = { 'content-type': 'text/javascript; charset=utf-8' }) {
    return { status, headers, body: typeof body === 'string' ? body : JSON.stringify(body) };
}

export function scriptedSite(routes, dns = {}) {
    const calls = [];
    return {
        calls,
        async resolve(hostname) {
            const answer = dns[hostname];
            if (typeof answer === 'function') return answer(hostname);
            if (answer === 'throw') {
                const error = new Error('ENOTFOUND');
                error.code = 'ENOTFOUND';
                throw error;
            }
            if (answer) return answer;
            return [{ address: '1.1.1.1', family: 4 }];
        },
        async transport(args) {
            calls.push(args);
            const key = `${args.hostname}${args.path}`;
            const handler = routes[key] ?? routes[args.path];
            if (!handler) throw new Error(`no fixture for ${key}`);
            const response = typeof handler === 'function' ? await handler(args, calls) : handler;
            return response;
        },
    };
}

export async function run(input, extra = {}) {
    const store = extra.store ?? memoryStore();
    const time = extra.clock ?? clock();
    const site = extra.site;
    const charges = [];
    const logs = [];
    const result = await runMonitor(input, {
        env: extra.env ?? { APIFY_ACTOR_TASK_ID: 'task-1', APIFY_ACTOR_RUN_ID: extra.runId ?? 'run-1' },
        now: time.now,
        sleep: time.sleep,
        resolve: extra.resolve ?? site.resolve,
        transport: extra.transport ?? site.transport,
        store,
        deliverRows: extra.deliverRows,
        chargeFn: extra.chargeFn ?? (async (options) => {
            charges.push(options);
            return { chargedCount: 1, eventChargeLimitReached: false };
        }),
        log: {
            info(message) {
                logs.push(message);
            },
        },
        runId: extra.runId ?? 'run-1',
    });
    return { ...result, store, charges, logs, calls: site?.calls ?? [], time };
}

export function inputFor(variantId = '794864229', url = 'https://demo.shop.test/products/coat', extra = {}) {
    return {
        watchlist: [{ productUrl: url, variantId, label: 'ad-1', ...extra }],
    };
}
