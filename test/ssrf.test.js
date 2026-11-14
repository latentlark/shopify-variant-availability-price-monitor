import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPublicHostname, assertPublicResolution, isPublicAddress } from '../src/ssrf.js';

test('public addresses are accepted and local ranges are rejected', () => {
    for (const address of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.15.255.255', '172.32.0.1', '2606:4700:4700::1111']) {
        assert.equal(isPublicAddress(address), true, address);
    }
    for (const address of [
        '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1',
        '172.31.255.255', '192.0.2.1', '192.168.1.1', '198.18.0.1', '198.51.100.1', '203.0.113.1',
        '224.0.0.1', '240.0.0.1', '255.255.255.255', '::1', '::', 'fc00::1', 'fd00::1', 'fe80::1',
        'ff02::1', '2001:db8::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '64:ff9b::127.0.0.1',
        '2002:7f00:1::',
    ]) {
        assert.equal(isPublicAddress(address), false, address);
    }
});

test('hostnames reject literals, metadata names, and single labels', () => {
    assert.equal(assertPublicHostname('Demo.Shop.Test.'), 'demo.shop.test');
    for (const host of ['127.0.0.1', '2130706433', 'localhost', 'metadata.google.internal', 'app.internal', 'printer.local', 'shop']) {
        assert.throws(() => assertPublicHostname(host), host);
    }
});

test('any private address in a DNS answer rejects the whole answer', () => {
    assert.throws(() => assertPublicResolution([
        { address: '1.1.1.1', family: 4 },
        { address: '10.0.0.5', family: 4 },
    ]));
    assert.deepEqual(assertPublicResolution([{ address: '1.1.1.1', family: 4 }]), [{ address: '1.1.1.1', family: 4 }]);
});
