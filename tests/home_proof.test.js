'use strict';

// Nachweis „zu Hause, an diesem Gerät“ (docs/home-proof.md) mit dem echten HTTPS-Empfänger.

const { describe, it, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { HomeProof, LIMITS, PROOF_PATH, REPORT_PATH } = require('../src/homeproof/homeproof');
const { makeSelfSigned } = require('../src/cache/selfsigned');
const { freshMacs } = require('../src/dns/neighbors');
const { createFeaturesRouter } = require('../src/api/routes/features');
const { CAPABILITIES } = require('../src/features/manager');

const MAC = 'aa:bb:cc:00:00:01';
const ROUTER = 'aa:bb:cc:00:00:fe';
const HOME = '127.0.0.1';
let tls, p, posts, reply, table, clock;

const nonce = () => crypto.randomBytes(32).toString('base64url');
const hashOf = (n) => crypto.createHash('sha256').update(n).digest('hex');

function make(o = {}) {
  p = new HomeProof({
    reporter: { post: async (to, body) => { posts.push([to, body]); return typeof reply === 'function' ? reply() : reply; } },
    stateDir: '/nirgends', tls, ports: [0], addresses: () => [{ address: HOME, family: 4 }],
    macsOf: async (ips) => (table ? new Map(ips.map((ip) => [ip, new Set(table[ip] || [])])) : null), mono: () => clock, ...o,
  });
  return p;
}

/** Wie die App: Es zählt genau dieses Zertifikat, am Fingerabdruck erkannt, nicht Name oder Aussteller. */
const pinned = (pin = tls.sha256) => ({
  ca: tls.cert,
  checkServerIdentity: (_host, cert) => (crypto.createHash('sha256').update(cert.raw).digest('hex') === pin ? undefined : new Error('pin')),
});
/** Erst der Fingerabdruck, dann die Zahl. → { status, body } | { error } */
function send(url, body, { headers = { 'X-GateControl-Proof': '1' }, method = 'POST', pin = tls.sha256 } = {}) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const req = https.request({ host: u.hostname, port: u.port, path: u.pathname, method, headers: { 'Content-Length': Buffer.byteLength(data), ...headers }, ...pinned(pin), agent: false }, (res) => {
      let s = '';
      res.on('data', (c) => { s += c; }).on('end', () => resolve({ status: res.statusCode, body: s ? JSON.parse(s) : null, headers: res.headers }));
    });
    req.on('error', (e) => resolve({ error: e.code || e.message }));
    req.end(data);
  });
}
const listens = (port) => new Promise((r) => { const s = net.connect(port, HOME); s.on('connect', () => { s.destroy(); r(true); }).on('error', () => r(false)); });

before(() => { tls = makeSelfSigned({ commonName: 'Test' }); });
beforeEach(() => { posts = []; reply = { ok: true, status: 200 }; table = { [HOME]: [MAC] }; clock = 1000; });
afterEach(() => { if (p) p.stop(); p = null; });

describe('home proof', () => {
  it('reports the MAC the gateway sees itself, whatever the device says; the number counts once', async () => {
    make();
    const n = nonce();
    const o = await p.open(hashOf(n));
    assert.deepEqual([o.tlsSha256, o.seconds, o.urls.length], [tls.sha256, 60, 1]);
    const r = await send(o.urls[0], { nonce: n, mac: ROUTER, ip: '192.168.1.9' }, {});
    assert.deepEqual([r.status, r.body], [200, { ok: true }]);
    assert.deepEqual(posts, [[REPORT_PATH, { hash: hashOf(n), mac: MAC, ip: HOME }]]);
    assert.ok(!JSON.stringify(posts).includes(n), 'the number itself stays here');
    assert.deepEqual(r.headers['access-control-allow-origin'], undefined);
    // nobody expects a number any more: shut
    assert.equal(await listens(new URL(o.urls[0]).port), false);
  });

  it('the same number twice, at once as well: one report', async () => {
    make();
    const [n, other] = [nonce(), nonce()];
    await p.open(hashOf(other)); // stays open
    const o = await p.open(hashOf(n));
    const rs = await Promise.all([1, 2, 3].map(() => send(o.urls[0], { nonce: n })));
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 403, 403]);
    assert.equal((await send(o.urls[0], { nonce: n })).status, 403);
    assert.equal(posts.length, 1);
  });

  it('an unknown number and one after its 60 seconds', async () => {
    make();
    const [n, late] = [nonce(), nonce()];
    const o = await p.open(hashOf(late));
    assert.deepEqual((await send(o.urls[0], { nonce: n })).body, { ok: false, code: 'unknown' });
    clock += 30_000;
    await p.open(hashOf(nonce())); // keeps the receiver open
    clock += LIMITS.ttlMs - 30_000;
    assert.equal((await send(o.urls[0], { nonce: late })).status, 403);
    assert.deepEqual(posts, []);
  });

  it('shuts by itself when the time is over', async () => {
    make({ mono: () => performance.now(), ttlMs: 200 });
    const o = await p.open(hashOf(nonce()));
    assert.equal(p.featureTelemetry().open, true);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(p.featureTelemetry().open, false);
    assert.equal(await listens(new URL(o.urls[0]).port), false);
  });

  it('a device behind another router, and the router itself', async () => {
    make({ routerIp: () => '192.168.1.1' });
    const ask = async () => { const n = nonce(); const o = await p.open(hashOf(n)); return (await send(o.urls[0], { nonce: n })).body; };
    table = { '192.168.1.1': [ROUTER] };
    assert.deepEqual(await ask(), { ok: false, code: 'behind_router' }, 'no neighbour');
    table = { '192.168.1.1': [ROUTER], [HOME]: [ROUTER] };
    assert.deepEqual(await ask(), { ok: false, code: 'behind_router' }, 'the MAC of the router');
    assert.deepEqual(posts, []);
  });

  it('asks the neighbour table anew each time: an address that went to another device', async () => {
    let mac = MAC;
    let asked = 0;
    const exec = async () => { asked += 1; if (!mac) throw new Error('ip'); return JSON.stringify([].concat(mac).map((m, i) => ({ dst: HOME, dev: `eth${i}`, lladdr: m, state: [i ? 'STALE' : 'REACHABLE'] }))); };
    make({ macsOf: (ips) => freshMacs(ips, { exec }) });
    for (const m of [MAC, 'aa:bb:cc:00:00:02']) {
      mac = m;
      const n = nonce();
      const o = await p.open(hashOf(n));
      assert.equal((await send(o.urls[0], { nonce: n })).status, 200);
      assert.equal(posts.at(-1)[1].mac, m);
    }
    assert.equal(asked, 2);
    // not readable: never what was there before; two different ones, on two interfaces: nobody knows which
    for (const bad of [null, [MAC, 'aa:bb:cc:00:00:02']]) {
      mac = bad;
      const n = nonce();
      const o = await p.open(hashOf(n));
      const r = await send(o.urls[0], { nonce: n });
      assert.deepEqual([r.status, r.body.code, posts.length], [409, 'unsure', 2]);
    }
    mac = [MAC, MAC]; // the same device over both
    const n = nonce();
    const o = await p.open(hashOf(n));
    assert.equal((await send(o.urls[0], { nonce: n })).status, 200);
  });

  it('what the table says: interfaces, states, spelling', async () => {
    const said = (v) => freshMacs(['192.168.1.9', '::ffff:192.168.1.8'], { exec: async () => (typeof v === 'string' ? v : JSON.stringify(v)) });
    const m = await said([{ dst: '192.168.1.9', lladdr: 'AA-BB-CC-00-00-01', state: ['STALE'] }, { dst: '192.168.1.9', lladdr: ROUTER, state: ['FAILED'] }, { dst: '192.168.1.9', state: ['INCOMPLETE'] }, null, { dst: 7 }, { dst: '192.168.1.8', lladdr: ROUTER, state: 'REACHABLE' }]);
    assert.deepEqual([[...m.get('192.168.1.9')], [...m.get('192.168.1.8')]], [[MAC], [ROUTER]]);
    assert.equal((await said('')).get('192.168.1.9').size, 0);
    for (const bad of ['{', '{}', 'null']) assert.equal(await said(bad), null, bad);
  });

  it('what the server says about it', async () => {
    make();
    for (const [answer, status, code] of [[{ ok: false, status: 403 }, 403, 'unknown'], [{ ok: false, status: 404 }, 403, 'unknown'], [{ ok: false, status: null }, 502, 'server'], [{ ok: false, status: 500 }, 502, 'server']]) {
      reply = answer;
      const n = nonce();
      const o = await p.open(hashOf(n));
      const r = await send(o.urls[0], { nonce: n });
      assert.deepEqual([r.status, r.body.code], [status, code]);
    }
  });

  it('only this one call: path, method, header, a web page, size, shape', async () => {
    make();
    const n = nonce();
    const o = await p.open(hashOf(n));
    const url = o.urls[0];
    const H = { 'X-GateControl-Proof': '1' };
    const got = [
      await send(url.replace(PROOF_PATH, '/'), { nonce: n }),
      await send(url, '', { method: 'GET' }),
      await send(url, '', { method: 'OPTIONS', headers: { Origin: 'https://page.example', 'Access-Control-Request-Headers': 'x-gatecontrol-proof' } }),
      await send(url, { nonce: n }, { headers: {} }),
      await send(url, { nonce: n }, { headers: { ...H, Origin: 'https://page.example' } }),
      await send(url, { nonce: n, x: 'x'.repeat(300) }),
      await send(url, 'nonce'),
      await send(url, { nonce: 7 }),
    ];
    assert.deepEqual(got.map((r) => r.status), [404, 405, 405, 405, 405, 400, 400, 400]);
    assert.ok(got.every((r) => !Object.keys(r.headers).some((h) => h.startsWith('access-control'))));
    assert.deepEqual(posts, []);
    assert.equal((await send(url, { nonce: n })).status, 200, 'the number is still good');
  });

  it('another certificate than the one the server named: the number is not sent', async () => {
    make();
    const n = nonce();
    const o = await p.open(hashOf(n));
    assert.deepEqual(await send(o.urls[0], { nonce: n }, { pin: 'f'.repeat(64) }), { error: 'pin' });
    const other = makeSelfSigned({ commonName: 'Test' });
    p.stop();
    make({ tls: other });
    const wrong = await p.open(hashOf(n));
    assert.ok((await send(wrong.urls[0], { nonce: n })).error, 'not the trusted one');
    assert.deepEqual(posts, []);
    assert.equal(p.pending.size, 1, 'the number never arrived');
  });

  it('ten tries a minute for one address, then 429; a minute later again', async () => {
    make();
    const o = await p.open(hashOf(nonce()));
    const many = [];
    for (let i = 0; i < 12; i++) many.push((await send(o.urls[0], { nonce: nonce() })).status);
    assert.deepEqual(many, [...Array(10).fill(403), 429, 429]);
    clock += LIMITS.windowMs;
    const n = nonce();
    const again = await p.open(hashOf(n));
    assert.equal((await send(again.urls[0], { nonce: n })).status, 200);
  });

  it('at most 32 numbers at a time, only a real hash', async () => {
    make();
    for (const bad of [undefined, null, 7, '', 'x'.repeat(64), 'A'.repeat(64)]) assert.deepEqual(await p.open(bad), { error: 'invalid' });
    const all = await Promise.all(Array.from({ length: LIMITS.open }, () => p.open(hashOf(nonce()))));
    assert.equal(new Set(all.map((o) => o.urls[0])).size, 1, 'one receiver for all');
    assert.deepEqual(await p.open(hashOf(nonce())), { error: 'busy' });
    // a newer number of the same sign-in takes the place of the one before
    const old = [...p.pending.keys()][0];
    assert.ok((await p.open(hashOf(nonce()), old)).urls);
    assert.ok(!p.pending.has(old) && p.pending.size === LIMITS.open);
  });

  it('the port of the cache is left alone, a taken one skipped; none free, no LAN address', async () => {
    const taken = net.createServer();
    const port = await new Promise((r) => taken.listen(0, HOME, () => r(taken.address().port)));
    try {
      make({ ports: [port, 0] });
      const o = await p.open(hashOf(nonce()));
      assert.notEqual(Number(new URL(o.urls[0]).port), port);
      p.stop();
      make({ ports: [port] });
      assert.deepEqual(await p.open(hashOf(nonce())), { error: 'port_busy' });
      assert.equal(p.pending.size, 0);
      p.stop();
    } finally { taken.close(); }
    make({ ports: [port], reservedPort: () => port });
    assert.deepEqual(await p.open(hashOf(nonce())), { error: 'port_busy' }, 'free now, but the cache is to have it');
    p.stop();
    make({ addresses: () => [] });
    assert.deepEqual(await p.open(hashOf(nonce())), { error: 'no_address' });
  });

  it('one device gets four connections and leaves the others their places; silent ones end', { timeout: 20_000 }, async () => {
    make({ ports: [0] });
    const n = nonce();
    const o = await p.open(hashOf(n));
    const port = Number(new URL(o.urls[0]).port);
    const open = [];
    const t = Date.now();
    for (let i = 0; i < 6; i++) open.push(new Promise((r) => { const s = net.connect({ port, host: HOME }); s.on('error', () => {}).on('close', () => r(Date.now() - t)); s.resume(); }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(p.sockets.get(HOME), LIMITS.connectionsPerAddress);
    const over = await Promise.all(open);
    assert.equal(over.filter((ms) => ms < 1000).length, 2, 'the fifth and sixth at once');
    assert.ok(over.every((ms) => ms < 8_000), String(over));
    for (let i = 0; i < 50 && p.sockets.size; i++) await new Promise((r) => setTimeout(r, 20)); // both ends have to notice
    assert.equal(p.sockets.size, 0);
    assert.equal((await send(o.urls[0], { nonce: n })).status, 200);
  });

  it('a slow or silent connection is ended', { timeout: 20_000 }, async () => {
    make();
    const o = await p.open(hashOf(nonce()));
    const t = Date.now();
    const code = await new Promise((resolve) => {
      const u = new URL(o.urls[0]);
      const req = https.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'X-GateControl-Proof': '1', 'Content-Length': 100 }, ...pinned(), agent: false }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', (e) => resolve(e.code));
      req.write('{');
    });
    assert.ok(code === 408 || code === 'ECONNRESET', String(code));
    assert.ok(Date.now() - t < 9_000);
  });

  it('the certificate stays the same after a restart, its key is readable for nobody else', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-proof-'));
    try {
      const pins = [];
      for (let i = 0; i < 2; i++) { make({ stateDir: dir, tls: null }); pins.push((await p.open(hashOf(nonce()))).tlsSha256); p.stop(); }
      assert.equal(pins[0], pins[1]);
      assert.equal(fs.statSync(path.join(dir, 'home-proof-tls', 'key.pem')).mode & 0o077, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('the order of the server, the capability; telemetry names no number, address or device', async () => {
    make();
    const app = express();
    app.use(express.json());
    app.use('/api', createFeaturesRouter({ featureMgr: { homeproof: p } }));
    const srv = await new Promise((r) => { const s = app.listen(0, HOME, () => r(s)); });
    const post = (body) => new Promise((resolve, reject) => {
      const d = JSON.stringify(body);
      const req = http.request({ host: HOME, port: srv.address().port, path: '/api/home-proof/open', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) } }, (res) => { let s = ''; res.on('data', (c) => { s += c; }).on('end', () => resolve([res.statusCode, JSON.parse(s)])); });
      req.on('error', reject); req.end(d);
    });
    try {
      assert.deepEqual(await post({}), [400, { error: 'invalid' }]);
      const h = hashOf(nonce());
      const [status, o] = await post({ hash: h });
      assert.equal(status, 200);
      assert.equal(o.tlsSha256, tls.sha256);
      const t = p.featureTelemetry();
      assert.deepEqual(Object.keys(t).sort(), ['enabled', 'open', 'port']);
      assert.ok(t.open);
    } finally { srv.close(); }
    assert.ok(CAPABILITIES.includes('home-proof'));
  });
});
