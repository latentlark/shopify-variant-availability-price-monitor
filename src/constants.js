/** Hard caps. Input may lower these. Input must not raise them. */
export const HARD_LIMITS = Object.freeze({
    maxProducts: 5,
    maxVariants: 20,
    maxRequests: 12,
    timeoutSeconds: 60,
    memoryMbytes: 256,
    variantResponseCap: 250,
    rateLimitMs: 1000,
    maxRetries: 1,
    maxRedirects: 3,
    maxRetryAfterMs: 10_000,
    maxBodyBytes: 1_500_000,
    maxSnapshots: 50,
    minTimeoutSeconds: 5,
    maxCrawlDelayMs: 5_000,
});

export const RULE_VERSION = '1.1.0';
export const SCHEMA_VERSION = 1;
export const CHARGE_EVENT = 'successful-product-check';
export const CHARGE_PRICE_USD = 0.005;
export const SOURCE = 'shopify_ajax_product';

export const SNAPSHOT_PREFIX = 'SNAPSHOT_';
export const LEDGER_KEY_PREFIX = 'CHARGE_LEDGER_';

export const USER_AGENT = 'LatentLarkVariantMonitor/1.0 (+https://shopify.dev/docs/api/ajax/reference/product; read-only)';

export const ROW_KEYS = Object.freeze([
    'label',
    'labels',
    'productUrl',
    'sourceUrl',
    'productHandle',
    'productId',
    'variantId',
    'variantTitle',
    'availability',
    'previousAvailability',
    'event',
    'changes',
    'priceMinor',
    'previousPriceMinor',
    'priceStatus',
    'priceComparison',
    'compareAtPriceMinor',
    'currency',
    'currencyStatus',
    'currencySource',
    'previousCurrency',
    'countryEmulation',
    'quantity',
    'source',
    'httpStatus',
    'reason',
    'checkedAt',
    'baselineObservedAt',
    'baselinePreserved',
    'baselineWrite',
    'consecutiveMissingChecks',
    'removalConfirmed',
    'coverage',
    'variantCoverage',
    'returnedVariantCount',
    'variantCap',
    'ruleVersion',
    'stateScope',
    'charged',
    'chargeEvent',
    'chargeReason',
    'chargeScope',
    'requestsUsed',
    'requestLimit',
    'limitations',
]);
