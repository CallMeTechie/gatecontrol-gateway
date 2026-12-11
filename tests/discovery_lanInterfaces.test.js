'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { lanSubnets, netmaskToPrefix, networkAddress, ipInCidr, isPhysicalLan } =
  require('../src/discovery/lanInterfaces');

const FAKE = {
  lo:           [{ address: '127.0.0.1',   netmask: '255.0.0.0',     family: 'IPv4', internal: true }],
  eth0:         [{ address: '192.168.1.50', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  gatecontrol0: [{ address: '10.8.0.79',    netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  wg0:          [{ address: '10.9.0.2',     netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  docker0:      [{ address: '172.17.0.1',   netmask: '255.255.0.0',   family: 'IPv4', internal: false }],
};

test('helpers compute prefix / network / membership', () => {
  assert.equal(netmaskToPrefix('255.255.255.0'), 24);
  assert.equal(netmaskToPrefix('255.255.0.0'), 16);
  assert.equal(netmaskToPrefix('255.255.255.128'), 25);
  assert.equal(networkAddress('192.168.1.50', '255.255.255.0'), '192.168.1.0');
  assert.equal(ipInCidr('192.168.1.1', '192.168.1.0', 24), true);
  assert.equal(ipInCidr('192.168.2.1', '192.168.1.0', 24), false);
  assert.equal(ipInCidr('10.0.0.255', '10.0.0.0', 24), true);
});

test('isPhysicalLan excludes loopback / WG (gatecontrol0 + wg*) / docker / VPN', () => {
  assert.equal(isPhysicalLan('eth0'), true);
  assert.equal(isPhysicalLan('ens18'), true);
  assert.equal(isPhysicalLan('lo'), false);
  assert.equal(isPhysicalLan('gatecontrol0'), false);
  assert.equal(isPhysicalLan('wg0'), false);      // generic WireGuard
  assert.equal(isPhysicalLan('docker0'), false);
  assert.equal(isPhysicalLan('tailscale0'), false);
});

test('lanSubnets returns only physical LAN subnets, marks default-route subnet primary', () => {
  const subs = lanSubnets('192.168.1.1', FAKE);
  assert.deepEqual(subs, [{ iface: 'eth0', cidr: '192.168.1.0/24', primary: true }]);
});

test('lanSubnets marks the subnet containing the default gw as primary (non-first)', () => {
  const two = {
    eth0: [{ address: '192.168.1.50', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    eth1: [{ address: '10.0.0.5',     netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  };
  const subs = lanSubnets('10.0.0.1', two); // gw lives in eth1's subnet
  assert.equal(subs.filter(s => s.primary).length, 1);
  assert.equal(subs.find(s => s.cidr === '10.0.0.0/24').primary, true);
  assert.equal(subs.find(s => s.cidr === '192.168.1.0/24').primary, false);
});

test('lanSubnets: deterministic fallback to first when no gw match, exactly one primary', () => {
  const two = {
    eth0: [{ address: '192.168.1.50', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    eth1: [{ address: '10.0.0.5',     netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  };
  const subs = lanSubnets(null, two); // no default gw → fall back to first
  assert.equal(subs.filter(s => s.primary).length, 1);
  assert.equal(subs[0].primary, true);
});

test('lanSubnets dedups same subnet and skips /32 host routes', () => {
  const ifaces = {
    eth0: [
      { address: '192.168.1.50', netmask: '255.255.255.0', family: 'IPv4', internal: false },
      { address: '192.168.1.51', netmask: '255.255.255.0', family: 'IPv4', internal: false }, // same /24 → dedup
    ],
    ens18: [{ address: '54.36.233.20', netmask: '255.255.255.255', family: 'IPv4', internal: false }], // /32 → skipped
  };
  const subs = lanSubnets('192.168.1.1', ifaces);
  assert.deepEqual(subs, [{ iface: 'eth0', cidr: '192.168.1.0/24', primary: true }]);
});

test('lanSubnets skips IPv6 addresses on a physical interface', () => {
  const ifaces = {
    eth0: [
      { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false },
      { address: '192.168.1.50', netmask: '255.255.255.0', family: 'IPv4', internal: false },
    ],
  };
  assert.deepEqual(lanSubnets('192.168.1.1', ifaces),
    [{ iface: 'eth0', cidr: '192.168.1.0/24', primary: true }]);
});

test('lanSubnets falls back to first when defaultGwIp matches no subnet', () => {
  const two = {
    eth0: [{ address: '192.168.1.50', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    eth1: [{ address: '10.0.0.5',     netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  };
  const subs = lanSubnets('8.8.8.8', two); // gw matches no subnet
  assert.equal(subs.filter(s => s.primary).length, 1);
  assert.equal(subs[0].primary, true);
});

test('lanWifi: the interface of lan_ip is wireless → true, wired → false, no LAN → null', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { lanWifi } = require('../src/discovery/lanInterfaces');
  const sys = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-sys-'));
  try {
    fs.mkdirSync(path.join(sys, 'class', 'net', 'wlan0', 'wireless'), { recursive: true });
    fs.mkdirSync(path.join(sys, 'class', 'net', 'eth0'), { recursive: true });
    const wlan = { wlan0: [{ address: '192.168.1.60', netmask: '255.255.255.0', family: 'IPv4', internal: false }] };
    assert.equal(lanWifi('192.168.1.1', wlan, sys), true);
    assert.equal(lanWifi('192.168.1.1', FAKE, sys), false);
    // cable and WLAN in the same LAN: the one with the default route counts
    const both = { ...FAKE, wlan0: [{ address: '192.168.7.60', netmask: '255.255.255.0', family: 'IPv4', internal: false }] };
    assert.equal(lanWifi('192.168.1.1', both, sys), false);
    assert.equal(lanWifi('192.168.7.1', both, sys), true);
    assert.equal(lanWifi('192.168.1.1', { lo: FAKE.lo }, sys), null);
    // an odd interface name never becomes a path
    assert.equal(lanWifi(null, { '../../x': wlan.wlan0 }, sys), null);
  } finally { fs.rmSync(sys, { recursive: true, force: true }); }
});
