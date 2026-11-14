import { assertPublicHostname, SsrfError } from './ssrf.js';

const HANDLE = /^[a-z0-9][a-z0-9-]{0,254}$/;
const LOCALE = /^[a-z]{2}(-[a-z]{2})?$/;
const VARIANT_ID = /^[1-9][0-9]{0,24}$/;

export function normalizeVariantId(value) {
    if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value <= 0) return null;
        return String(value);
    }
    if (typeof value === 'string' && VARIANT_ID.test(value.trim())) return value.trim();
    return null;
}

export function normalizeLabel(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string') return { error: 'label_invalid' };
    const label = value.trim();
    if (label.length === 0 || label.length > 120) return { error: 'label_invalid' };
    if (/[\u0000-\u001f\u007f]/.test(label)) return { error: 'label_invalid' };
    return { label };
}

export function normalizeLocale(value) {
    if (value === undefined || value === null || value === '') return { locale: null };
    if (typeof value !== 'string' || !LOCALE.test(value.trim().toLowerCase())) return { error: 'locale_invalid' };
    return { locale: value.trim().toLowerCase() };
}

function rejectUrl(reason) {
    const error = new SsrfError(reason);
    return { error: error.reason };
}

export function parseProductUrl(raw) {
    if (typeof raw !== 'string' || raw.trim() === '') return rejectUrl('url');
    let url;
    try {
        url = new URL(raw.trim());
    } catch {
        return rejectUrl('url');
    }
    if (url.username || url.password) return rejectUrl('credentials');
    if (url.protocol !== 'https:') return rejectUrl('protocol');
    if (url.port && url.port !== '443') return rejectUrl('port');
    let hostname;
    try {
        hostname = assertPublicHostname(url.hostname);
    } catch (error) {
        return rejectUrl(error.reason || 'hostname');
    }
    if (url.pathname.includes('\\') || url.pathname.includes('..')) return rejectUrl('path');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const match = path.match(/^\/(?:([a-z]{2}(?:-[a-z]{2})?)\/)?products\/([^/]+?)(?:\.js)?$/i);
    if (!match) return rejectUrl('path');
    const locale = match[1] ? match[1].toLowerCase() : null;
    if (locale && !LOCALE.test(locale)) return rejectUrl('locale');
    const handle = match[2].toLowerCase();
    if (!HANDLE.test(handle)) return rejectUrl('handle');
    return {
        hostname,
        origin: `https://${hostname}`,
        locale,
        handle,
        productUrl: `https://${hostname}${locale ? `/${locale}` : ''}/products/${handle}`,
        productPath: `${locale ? `/${locale}` : ''}/products/${handle}.js`,
    };
}

export function endpointFromPath(hostname, pathname) {
    const product = parseProductUrl(`https://${hostname}${pathname}`);
    if (!product.error) return { purpose: 'product', ...product };
    if (pathname === '/robots.txt') {
        return { purpose: 'robots', hostname, path: pathname };
    }
    const cart = pathname.match(/^\/(?:([a-z]{2}(?:-[a-z]{2})?)\/)?cart\.js$/i);
    if (cart) {
        const locale = cart[1] ? cart[1].toLowerCase() : null;
        if (locale && !LOCALE.test(locale)) return { error: 'path' };
        return { purpose: 'currency', hostname, locale, path: pathname };
    }
    return { error: 'path' };
}

export function productIdentity(product) {
    return `${product.origin}|${product.locale || ''}|${product.handle}`;
}

export function variantIdentity(product, variantId) {
    return `${productIdentity(product)}|${variantId}`;
}
