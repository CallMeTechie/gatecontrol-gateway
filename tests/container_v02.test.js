'use strict';

// Vertrag V0.2 (docs/feature-con10er-integration.md, §10.3 und §10.5):
// probe.gw.internal beantwortet der HTTP-Proxy selbst; GC_ALLOW_TARGETS ist die
// einzige Ausnahme vom Host-Guard (nur genau dieser Port, Metadaten/Link-Local nie).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Router } = require('../src/core/proxy/router');
const { createHttpProxy, isProbeRequest } = require('../src/core/proxy/http');
const { createHostGuard, REASON } = require('../src/core/net/hostGuard');
const { createAttachedNetworks } = require('../src/core/net/attached');
const { parseConfig, parseAllowTargets } = require('../src/core/config');

const v4 = (address, prefix) => ({ address, family: 'IPv4', cidr: `${address}/${prefix}`, internal: false });

function guard({ allowTargets = [], dnsMap = {} } = {}) {
  const attached = createAttachedNetworks({ interfaces: () => ({ eth0: [v4('172.19.0.3', 16)] }), reverse: async () => ['gw.shop_default.'] });
  return createHostGuard({
    attached,
    allowTargets,
    lookup: async (h) => { if (!dnsMap[h]) throw new Error('ENOTFOUND'); return dnsMap[h].map((address) => ({ address })); },
    defaultGateway: () => '172.19.0.1',
  });
}

describe('§10.3 probe.gw.internal', () => {
  const request = (port, headers) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/', headers }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b, type: res.headers['content-type'] }));
    }).on('error', reject);
  });

  it('answers 200 {ok, gateway} without forwarding (Host or X-Gateway-Target-Domain, with port)', async () => {
    let forwarded = 0;
    const router = { resolve: () => { forwarded += 1; return null; } };
    const proxy = createHttpProxy({ router, probeName: 'srv-hetzner-01', hostGuard: { check: async () => { forwarded += 1; return { ok: false }; } } });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const port = proxy.address().port;
    try {
      for (const headers of [{ host: 'probe.gw.internal' }, { host: 'PROBE.gw.internal:8080' }, { host: 'x', 'x-gateway-target-domain': 'probe.gw.internal' }]) {
        const r = await request(port, headers);
        assert.equal(r.status, 200);
        assert.match(r.type, /application\/json/);
        assert.deepEqual(JSON.parse(r.body), { ok: true, gateway: 'srv-hetzner-01' });
      }
      assert.equal(forwarded, 0, 'no route lookup, no target');
    } finally { proxy.close(); }
  });

  it('without probeName (home profile) the name is an ordinary domain', async () => {
    const proxy = createHttpProxy({ router: new Router() });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    try {
      const r = await request(proxy.address().port, { host: 'probe.gw.internal' });
      assert.equal(r.status, 502);
    } finally { proxy.close(); }
  });

  it('recognises only the exact name', () => {
    assert.equal(isProbeRequest({ headers: { host: 'probe.gw.internal.evil' } }), false);
    assert.equal(isProbeRequest({ headers: { host: 'xprobe.gw.internal' } }), false);
  });
});

describe('§10.5 GC_ALLOW_TARGETS', () => {
  const hostDocker = { 'host.docker.internal': ['172.19.0.1'] };

  it('allows the released host:port even on the Docker host (bridge gateway)', async () => {
    const g = guard({ allowTargets: [{ host: 'host.docker.internal', port: 8443 }], dnsMap: hostDocker });
    assert.deepEqual(await g.check('host.docker.internal', { port: 8443 }), { ok: true, address: '172.19.0.1', allowTarget: true });
  });

  it('only exactly that port, and not without a port', async () => {
    const g = guard({ allowTargets: [{ host: 'host.docker.internal', port: 8443 }], dnsMap: hostDocker });
    assert.equal((await g.check('host.docker.internal', { port: 22 })).reason, REASON);
    assert.equal((await g.check('host.docker.internal')).ok, false);
    assert.equal((await g.check('172.19.0.1', { port: 8443 })).ok, false, 'the IP itself is not released');
  });

  it('metadata, link-local and loopback stay blocked even when released', async () => {
    const g = guard({
      allowTargets: [{ host: 'evil', port: 80 }, { host: '169.254.169.254', port: 80 }, { host: 'lo', port: 80 }],
      dnsMap: { evil: ['169.254.169.254'], lo: ['127.0.0.1'] },
    });
    for (const h of ['evil', '169.254.169.254', 'lo']) assert.equal((await g.check(h, { port: 80 })).ok, false, h);
  });

  it('without the list nothing changes (Docker host refused)', async () => {
    const g = guard({ dnsMap: hostDocker });
    assert.equal((await g.check('host.docker.internal', { port: 8443 })).ok, false);
  });

  it('parsing: host:port list, at most 4, invalid entries are errors', () => {
    assert.deepEqual(parseAllowTargets('host.docker.internal:8443, 10.0.0.5:3000'), [
      { host: 'host.docker.internal', port: 8443 }, { host: '10.0.0.5', port: 3000 },
    ]);
    assert.deepEqual(parseAllowTargets(''), []);
    assert.deepEqual(parseAllowTargets(undefined), []);
    assert.throws(() => parseAllowTargets('a:1,b:2,c:3,d:4,e:5'), /at most 4/);
    for (const bad of ['host', 'host:', 'host:0', 'host:70000', 'bad host:80', ':80']) assert.throws(() => parseAllowTargets(bad), /invalid entry/, bad);
  });

  it('read from gateway.env in the container profile', () => {
    const raw = ['GC_SERVER_URL=https://gc.example.de', `GC_API_TOKEN=gc_gw_${'a'.repeat(64)}`, `GC_GATEWAY_TOKEN=${'b'.repeat(64)}`,
      'GC_PROFILE=container', 'GC_TRANSPORT=direct', 'GC_ALLOW_TARGETS=host.docker.internal:8443'].join('\n');
    assert.deepEqual(parseConfig(raw, { env: {} }).allowTargets, [{ host: 'host.docker.internal', port: 8443 }]);
    assert.throws(() => parseConfig(raw.replace('8443', 'x'), { env: {} }), /GC_ALLOW_TARGETS/);
  });
});
