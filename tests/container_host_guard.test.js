'use strict';

// Host-Guard für Docker-DNS-Ziele (docs/feature-con10er-integration.md, 5.2 und 8):
// nur Adressen in angehängten Netzen; Loopback, Link-Local, Metadaten-IP, die
// eigenen Adressen, der Docker-Host und das Netz con10er-gc sind gesperrt. Die
// Schnittstellen werden höchstens 5 s gemerkt.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { createHostGuard, firstHost, readDefaultGateway, REASON } = require('../src/core/net/hostGuard');
const { createAttachedNetworks, networkFromPtr, networkNames, addressIn, CACHE_MS } = require('../src/core/net/attached');
const { Router } = require('../src/core/proxy/router');
const { createHttpProxy } = require('../src/core/proxy/http');
const { pipeGuarded } = require('../src/core/proxy/tcp');

const v4 = (address, prefix) => ({ address, family: 'IPv4', cidr: `${address}/${prefix}`, internal: false });
const PTR = {
  '172.19.0.3': ['gw.shop-prod_default.'],
  '172.20.0.4': ['gw.blog_default.'],
  '172.30.0.2': ['gw.con10er-gc.'],
};

function setup({ ifaces, dnsMap = {}, now } = {}) {
  let current = ifaces || {
    lo: [{ address: '127.0.0.1', family: 'IPv4', cidr: '127.0.0.1/8', internal: true }],
    eth0: [v4('172.19.0.3', 16)],
    eth1: [v4('172.30.0.2', 24)],
    gatecontrol0: [v4('10.8.0.17', 24)],
  };
  let reads = 0;
  const attached = createAttachedNetworks({
    interfaces: () => { reads += 1; return current; },
    reverse: async (ip) => PTR[ip] || [],
    excludeIfaces: ['gatecontrol0'],
    now,
  });
  const guard = createHostGuard({
    attached,
    blockedNetworks: () => ['con10er-gc'],
    lookup: async (h) => {
      if (!dnsMap[h]) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      return dnsMap[h].map((address) => ({ address }));
    },
    defaultGateway: () => '172.19.0.1',
  });
  return { guard, attached, setIfaces: (v) => { current = v; }, reads: () => reads };
}

describe('host guard', () => {
  it('allows a Docker-DNS name that resolves into an attached network', async () => {
    const { guard } = setup({ dnsMap: { 'shop-prod-web-1': ['172.19.0.9'] } });
    assert.deepEqual(await guard.check('shop-prod-web-1'), { ok: true, address: '172.19.0.9' });
  });

  for (const [what, host, dnsMap] of [
    ['metadata IP 169.254.169.254', '169.254.169.254'],
    ['loopback 127.0.0.1', '127.0.0.1'],
    ['loopback via name', 'evil', { evil: ['127.0.0.1'] }],
    ['host IP (gateway of the Docker network)', '172.19.0.1'],
    ['the gateway itself', '172.19.0.3'],
    ['network con10er-gc', '172.30.0.7'],
    ['tunnel network (WireGuard interface excluded)', '10.8.0.1'],
    ['LAN outside the attached networks', '192.168.1.10'],
    ['IPv6 loopback', '::1'],
    ['IPv6 link-local', 'fe80::1'],
    ['IPv6 metadata', 'fd00:ec2::254'],
    ['IPv4-mapped loopback', '::ffff:127.0.0.1'],
  ]) {
    it(`refuses ${what}`, async () => {
      const { guard } = setup({ dnsMap });
      const r = await guard.check(host);
      assert.equal(r.ok, false);
      assert.equal(r.reason, REASON);
    });
  }

  it('picks the first allowed address of a name (and dials exactly that one)', async () => {
    const { guard } = setup({ dnsMap: { web: ['127.0.0.1', '172.19.0.9'] } });
    assert.deepEqual(await guard.check('web'), { ok: true, address: '172.19.0.9' });
  });

  it('unresolvable names are refused with their own reason', async () => {
    const { guard } = setup();
    assert.deepEqual(await guard.check('nope'), { ok: false, reason: 'target_unresolvable' });
  });

  it('a network attached later is seen after at most 5 s (cache refresh)', async () => {
    let t = 0;
    const s = setup({ now: () => t, dnsMap: { blog: ['172.20.0.9'] } });
    assert.equal((await s.guard.check('blog')).ok, false);
    s.setIfaces({ eth0: [v4('172.19.0.3', 16)], eth2: [v4('172.20.0.4', 16)] });
    t += 1000;
    assert.equal((await s.guard.check('blog')).ok, false, 'still cached');
    t += CACHE_MS;
    assert.equal((await s.guard.check('blog')).ok, true, 'fresh list after the cache time');
    assert.ok(CACHE_MS <= 5000);
  });

  it('a detached network is refused again after the cache time', async () => {
    let t = 0;
    const s = setup({ now: () => t, dnsMap: { web: ['172.19.0.9'] } });
    assert.equal((await s.guard.check('web')).ok, true);
    s.setIfaces({ eth1: [v4('172.30.0.2', 24)] });
    t += CACHE_MS;
    assert.equal((await s.guard.check('web')).ok, false);
  });

  it('cache is never longer than 5 s, even if asked for', () => {
    let t = 0;
    let reads = 0;
    const a = createAttachedNetworks({ interfaces: () => { reads += 1; return {}; }, reverse: async () => [], cacheMs: 60_000, now: () => t });
    return (async () => {
      await a.list(); t += 5_000; await a.list();
      assert.equal(reads, 2);
    })();
  });
});

describe('attached networks (names via PTR)', () => {
  it('reads network names from the PTR record <container>.<network>.', () => {
    assert.equal(networkFromPtr('gw.shop-prod_default.'), 'shop-prod_default');
    assert.equal(networkFromPtr('gw.con10er-gc'), 'con10er-gc');
    assert.equal(networkFromPtr('nodot'), null);
    assert.equal(networkFromPtr(undefined), null);
  });

  it('lists names and finds the local address', async () => {
    const { attached } = setup();
    assert.deepEqual(await networkNames(attached), ['con10er-gc', 'shop-prod_default']);
    assert.equal(await addressIn(attached, 'con10er-gc'), '172.30.0.2');
    assert.equal(await addressIn(attached, 'missing'), null);
  });

  it('helpers: first host of a subnet, default gateway from /proc/net/route', () => {
    assert.equal(firstHost('172.19.0.3', 16), '172.19.0.1');
    assert.equal(firstHost('10.1.2.200', 25), '10.1.2.129');
    assert.equal(firstHost('10.0.0.1', 32), null);
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-route-')), 'route');
    fs.writeFileSync(f, 'Iface\tDestination\tGateway\tFlags\neth0\t00000000\t010013AC\t0003\n');
    assert.equal(readDefaultGateway(f), '172.19.0.1');
    assert.equal(readDefaultGateway('/nonexistent/route'), null);
  });
});

describe('host guard in the proxies', () => {
  it('HTTP proxy answers 502 for a target outside the attached networks and dials the checked address otherwise', async () => {
    const backend = http.createServer((req, res) => res.end('ok'));
    await new Promise((r) => backend.listen(0, '127.0.0.1', r));
    const router = new Router();
    router.setRoutes([
      { id: 1, domain: 'meta.example', target_lan_host: '169.254.169.254', target_lan_port: 80 },
      { id: 2, domain: 'good.example', target_lan_host: 'svc', target_lan_port: backend.address().port },
    ]);
    const checked = [];
    // Test-Guard: „svc“ → 127.0.0.1 erlaubt (nur hier, damit ein lokales Backend reicht)
    const fake = { check: async (h) => { checked.push(h); return h === 'svc' ? { ok: true, address: '127.0.0.1' } : { ok: false, reason: REASON, address: h }; } };
    const proxy = createHttpProxy({ router, hostGuard: fake });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const get = (host) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: proxy.address().port, path: '/', headers: { host } }, (res) => {
        let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
      }).on('error', reject);
    });
    try {
      const bad = await get('meta.example');
      assert.equal(bad.status, 502);
      assert.match(bad.body, /target_outside_attached_networks/);
      assert.deepEqual(await get('good.example'), { status: 200, body: 'ok' });
      assert.deepEqual(checked, ['169.254.169.254', 'svc']);
    } finally {
      proxy.close(); backend.close();
    }
  });

  it('TCP: a refused target closes the client without dialling', async () => {
    let dialled = false;
    const target = net.createServer(() => { dialled = true; });
    await new Promise((r) => target.listen(0, '127.0.0.1', r));
    const front = net.createServer((sock) => pipeGuarded(sock, '127.0.0.1', target.address().port, { check: async () => ({ ok: false, reason: REASON }) }));
    await new Promise((r) => front.listen(0, '127.0.0.1', r));
    try {
      await new Promise((resolve) => {
        const c = net.connect(front.address().port, '127.0.0.1');
        c.on('close', resolve);
        c.on('error', () => {});
      });
      assert.equal(dialled, false);
    } finally { front.close(); target.close(); }
  });
});
