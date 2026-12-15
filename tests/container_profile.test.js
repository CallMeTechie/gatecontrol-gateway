'use strict';

// Profilauswahl und Konfiguration des Container-Gateways
// (docs/feature-con10er-integration.md, Abschnitte 4.3, 6 und 7) und ein Start
// des Profils container im Modus direct gegen einen gefälschten GateControl-Server.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');
const { parseConfig, resolveProfile } = require('../src/core/config');
const { capabilitiesFor, shortStatus, isPrivateIpv4, waitForConfig, startUnpairedStatus, startContainer } = require('../src/profiles/container');
const { createSelfUpdateRouter } = require('../src/core/api/routes/selfUpdate');
const { SniL4Routes } = require('../src/core');
const { makeCa, issueWithKey, signCsr } = require('./helpers/gatewayCa');

const TOKEN = 'gc_gw_' + 'a'.repeat(64);
const GW_TOKEN = 'b'.repeat(64);
const WG = [
  'GC_TUNNEL_IP=10.8.0.17', 'WG_PRIVATE_KEY=priv', 'WG_PUBLIC_KEY=pub', 'WG_ENDPOINT=gc.example.de:51820',
  'WG_SERVER_PUBLIC_KEY=srv', 'WG_ADDRESS=10.8.0.17/24',
];
const env = (...lines) => [`GC_SERVER_URL=https://gc.example.de`, `GC_API_TOKEN=${TOKEN}`, `GC_GATEWAY_TOKEN=${GW_TOKEN}`, ...lines].join('\n');

describe('profile selection', () => {
  it('defaults to home', () => {
    assert.equal(resolveProfile({}, {}), 'home');
  });
  it('process environment wins over gateway.env', () => {
    assert.equal(resolveProfile({ GC_PROFILE: 'container' }, { GC_PROFILE: 'home' }), 'container');
    assert.equal(resolveProfile({}, { GC_PROFILE: 'container' }), 'container');
    assert.equal(resolveProfile({ GC_PROFILE: ' Container ' }, {}), 'container');
  });
  it('an unknown profile is an error, not a silent fallback', () => {
    assert.throws(() => resolveProfile({ GC_PROFILE: 'edge' }, {}), /GC_PROFILE must be one of home\|container/);
  });
});

describe('config parsing', () => {
  it('home: unchanged schema, WireGuard required, marked profile home / transport tunnel', () => {
    const c = parseConfig(env(...WG), { env: {} });
    assert.equal(c.profile, 'home');
    assert.equal(c.transport, 'tunnel');
    assert.equal(c.tunnelIp, '10.8.0.17');
    assert.equal(c.wg.endpoint, 'gc.example.de:51820');
    assert.throws(() => parseConfig(env(), { env: {} }), /GC_TUNNEL_IP/);
  });

  it('container + direct: no WireGuard values needed, default port 8443', () => {
    const c = parseConfig(env('GC_PROFILE=container', 'GC_TRANSPORT=direct'), { env: {} });
    assert.equal(c.profile, 'container');
    assert.equal(c.transport, 'direct');
    assert.equal(c.directPort, 8443);
    assert.equal(c.tunnelIp, null);
    assert.equal(c.wg, null);
    assert.equal(c.proxyPort, 8080);
    assert.equal(c.apiPort, 9876);
  });

  it('container + direct with GC_DIRECT_PORT; local with network and fixed address', () => {
    assert.equal(parseConfig(env('GC_PROFILE=container', 'GC_TRANSPORT=direct', 'GC_DIRECT_PORT=18443'), { env: {} }).directPort, 18443);
    const l = parseConfig(env('GC_TRANSPORT=local', 'GC_LOCAL_ADDRESS=172.30.0.2'), { env: { GC_PROFILE: 'container' } });
    assert.equal(l.transport, 'local');
    assert.equal(l.localNetwork, 'con10er-gc');
    assert.equal(l.localAddress, '172.30.0.2');
  });

  it('container + tunnel (default) needs the WireGuard values', () => {
    const c = parseConfig(env('GC_PROFILE=container', ...WG), { env: {} });
    assert.equal(c.transport, 'tunnel');
    assert.equal(c.tunnelIp, '10.8.0.17');
    assert.throws(() => parseConfig(env('GC_PROFILE=container'), { env: {} }), /GC_TUNNEL_IP/);
  });

  it('gateway.env wins over the process environment for GC_TRANSPORT', () => {
    const c = parseConfig(env('GC_TRANSPORT=direct'), { env: { GC_PROFILE: 'container', GC_TRANSPORT: 'local' } });
    assert.equal(c.transport, 'direct');
  });

  it('rejects an unknown transport, a low direct port and a bad network name', () => {
    assert.throws(() => parseConfig(env('GC_PROFILE=container', 'GC_TRANSPORT=udp'), { env: {} }));
    assert.throws(() => parseConfig(env('GC_PROFILE=container', 'GC_TRANSPORT=direct', 'GC_DIRECT_PORT=443'), { env: {} }));
    assert.throws(() => parseConfig(env('GC_PROFILE=container', 'GC_TRANSPORT=local', 'GC_LOCAL_NETWORK=../x'), { env: {} }));
  });
});

describe('container profile helpers', () => {
  it('capabilities per transport (6.4)', () => {
    assert.deepEqual(capabilitiesFor('direct'), ['profile-container', 'docker-dns', 'path-routes', 'transport-direct']);
    assert.deepEqual(capabilitiesFor('local'), ['profile-container', 'docker-dns', 'path-routes', 'transport-local']);
    assert.deepEqual(capabilitiesFor('tunnel'), ['profile-container', 'docker-dns', 'path-routes', 'udp-routes']);
  });
  it('status shape of contract section 7', () => {
    const s = shortStatus({ transport: 'local', paired: true, serverReachable: false });
    assert.deepEqual(Object.keys(s).sort(), ['ok', 'paired', 'server_reachable', 'transport', 'version']);
    assert.equal(s.ok, true);
    assert.equal(s.version, require('../package.json').version);
  });
  it('local mode only on a private address', () => {
    assert.equal(isPrivateIpv4('172.30.0.2'), true);
    assert.equal(isPrivateIpv4('203.0.113.5'), false);
    assert.equal(isPrivateIpv4('169.254.1.1'), false);
  });
  it('waits for gateway.env until it is valid', async () => {
    let n = 0;
    const cfg = await waitForConfig('/x', { sleep: async () => {}, load: () => { n += 1; if (n < 3) throw Object.assign(new Error('nope'), { code: 'ENOENT' }); return { ok: true }; } });
    assert.deepEqual(cfg, { ok: true });
    assert.equal(n, 3);
  });
  it('before pairing: loopback status says paired:false', async () => {
    const srv = await startUnpairedStatus(0, 'direct');
    try {
      const body = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: srv.address().port, path: '/api/status' }, (res) => {
        let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve(JSON.parse(b)));
      }));
      assert.equal(body.paired, false);
      assert.equal(body.transport, 'direct');
    } finally { srv.close(); }
  });
  it('self-update answers "managed" and writes no flag', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-su-'));
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use(createSelfUpdateRouter({ stateDir: dir, managed: true }));
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    try {
      const r = await fetch(`http://127.0.0.1:${srv.address().port}/self-update`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"request_id":"r1"}' });
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { ok: true, skipped: 'managed', managed: true });
      assert.equal(fs.existsSync(path.join(dir, 'pending-update')), false);
    } finally { srv.close(); }
  });
  it('direct mode keeps L4 routes for SNI without listeners', async () => {
    const m = new SniL4Routes();
    await m.setRoutes([{ id: 5, listen_port: 2222, target_lan_host: 'git', target_lan_port: 22 }]);
    assert.equal(m.byId(5).target_lan_host, 'git');
    assert.equal(m.byId(6), null);
    assert.deepEqual(m.listListenerPorts(), []);
  });
});

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

describe('container profile: start in direct mode against a fake GateControl', () => {
  const ca = makeCa();
  const client = issueWithKey(ca, { cn: 'gatecontrol' });
  const heartbeats = [];
  let gc; let ctx; let ports;

  before(async () => {
    gc = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401); return res.end(); }
        const url = req.url.split('?')[0];
        res.setHeader('Content-Type', 'application/json');
        if (url === '/api/v1/gateway/cert') return res.end(JSON.stringify({ cert: signCsr(ca, JSON.parse(body).csr), ca: ca.cert, not_after: 'x' }));
        if (url === '/api/v1/gateway/config') return res.end(JSON.stringify({ config_hash_version: 2, peer_id: 17, transport: 'direct', profile: 'container', routes: [], l4_routes: [{ id: 9, listen_port: 2222, target_lan_host: 'git', target_lan_port: 22 }] }));
        if (url === '/api/v1/gateway/config/check') { res.writeHead(304); return res.end(); }
        if (url === '/api/v1/gateway/heartbeat') { heartbeats.push(JSON.parse(body)); return res.end('{"ok":true}'); }
        res.writeHead(404); return res.end('{}');
      });
    });
    await new Promise((r) => gc.listen(0, '127.0.0.1', r));
    ports = { proxy: await freePort(), api: await freePort(), direct: await freePort() };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-ctr-'));
    const envPath = path.join(dir, 'gateway.env');
    fs.writeFileSync(envPath, [
      `GC_SERVER_URL=http://127.0.0.1:${gc.address().port}`, `GC_API_TOKEN=${TOKEN}`, `GC_GATEWAY_TOKEN=${GW_TOKEN}`,
      'GC_PROFILE=container', 'GC_TRANSPORT=direct', `GC_DIRECT_PORT=${ports.direct}`,
      `GC_PROXY_PORT=${ports.proxy}`, `GC_API_PORT=${ports.api}`, 'GC_HEARTBEAT_INTERVAL_S=600',
    ].join('\n'));
    ctx = await startContainer({ envPath, onRestart: () => {} });
    for (let i = 0; i < 50 && heartbeats.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
  });

  after(async () => {
    ctx.hb.stop(); ctx.poller.stop(); ctx.certMgr.stop();
    await ctx.direct.close();
    await new Promise((r) => ctx.apiServer.close(r));
    await new Promise((r) => ctx.httpProxyServer.close(r));
    gc.close();
  });

  it('starts only the core: no WireGuard, no TCP listener per L4 route, no rekey', () => {
    assert.equal(ctx.rekey, null);
    assert.equal(ctx.udpMgr, null);
    assert.equal(ctx.tcpMgr.byId(9).target_lan_host, 'git');
    assert.equal(ctx.featureMgr, undefined);
  });

  it('heartbeat carries profile, transport, networks, local_address and capabilities', () => {
    const hb = heartbeats[0];
    assert.ok(hb, 'heartbeat sent');
    assert.equal(hb.profile, 'container');
    assert.equal(hb.transport, 'direct');
    assert.ok(Array.isArray(hb.networks));
    assert.equal(hb.local_address, null);
    assert.deepEqual(hb.capabilities, ['profile-container', 'docker-dns', 'path-routes', 'transport-direct']);
    assert.equal(hb.telemetry.runtime, 'container');
    assert.equal(hb.telemetry.direct_cert.state, 'valid');
    assert.equal(hb.l4_listeners_missing, 0, 'L4 via SNI counts as present');
  });

  it('GET /api/status on loopback without token: contract fields', async () => {
    const r = await fetch(`http://127.0.0.1:${ports.api}/api/status`);
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.ok, true);
    assert.equal(b.transport, 'direct');
    assert.equal(b.paired, true);
    assert.equal(b.server_reachable, true);
  });

  it('API over mTLS (SNI api.gw.internal) requires the gateway token and returns status + contract fields', async () => {
    const ask = (headers) => new Promise((resolve, reject) => {
      const s = tls.connect({ host: '127.0.0.1', port: ports.direct, servername: 'api.gw.internal', ca: ca.cert, ...client, checkServerIdentity: () => undefined });
      let data = '';
      s.on('secureConnect', () => s.write(`GET /api/status HTTP/1.1\r\nHost: api\r\nConnection: close\r\n${headers}\r\n`));
      s.on('data', (d) => { data += d; });
      s.on('close', () => resolve(data));
      s.on('error', reject);
    });
    assert.match(await ask(''), /^HTTP\/1\.1 401/);
    const ok = await ask(`X-Gateway-Token: ${GW_TOKEN}\r\n`);
    assert.match(ok, /^HTTP\/1\.1 200/);
    assert.match(ok, /"transport":"direct"/);
    assert.match(ok, /"http_proxy_healthy"/);
  });
});
