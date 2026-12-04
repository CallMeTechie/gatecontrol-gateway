'use strict';

// „Schlüssel erneuern“, Gateway-Teil (docs/key-rotation.md).
// Alle Schlüssel und Tokens hier sind offensichtliche Platzhalter, zur Laufzeit erzeugt.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const {
  createRekeyManager, requestRekey, validateRekeyEnv, mergeLocalEntries, envReplaceable, isWgKey, RekeyError, REKEY_PATH,
} = require('../src/setup/rekey');
const { createConfigFetcher, Poller } = require('../src/sync/poller');
const { checkHash } = require('../src/sync/syncClient');
const { sendHeartbeat } = require('../src/heartbeat');
const { createConfigChangedRouter } = require('../src/api/routes/configChanged');
const { startFakePairServer } = require('./helpers/fakePairServer');

const dummyKey = (n) => Buffer.alloc(32, n).toString('base64');
const OLD = { api: 'gc_gw_' + 'a'.repeat(64), gw: 'b'.repeat(64), priv: dummyKey(1), pub: dummyKey(2), psk: dummyKey(3) };
const NEW = { api: 'gc_gw_' + 'c'.repeat(64), gw: 'd'.repeat(64), priv: dummyKey(4), pub: dummyKey(5), psk: dummyKey(6) };

function env(k, { serverUrl = 'https://gate.example.test', extra = [] } = {}) {
  return [
    '# GateControl Home Gateway — Pairing Config',
    '# Peer: Testgateway (ID: 7)',
    '',
    `GC_SERVER_URL=${serverUrl}`,
    `GC_API_TOKEN=${k.api}`,
    `GC_GATEWAY_TOKEN=${k.gw}`,
    'GC_TUNNEL_IP=10.8.0.7',
    'GC_PROXY_PORT=8080',
    'GC_API_PORT=9876',
    'GC_HEARTBEAT_INTERVAL_S=30',
    'GC_POLL_INTERVAL_S=300',
    `WG_PRIVATE_KEY=${k.priv}`,
    `WG_PUBLIC_KEY=${k.pub}`,
    `WG_PRESHARED_KEY=${k.psk}`,
    'WG_ENDPOINT=gate.example.test:51820',
    `WG_SERVER_PUBLIC_KEY=${dummyKey(9)}`,
    'WG_ADDRESS=10.8.0.7/32',
    'WG_ALLOWED_IPS=10.8.0.1/32',
    'WG_DNS=10.8.0.1',
    ...extra,
    '',
  ].join('\n');
}

/** Logger, der alles festhält – zum Prüfen, dass nie ein Geheimnis darin steht. */
function captureLogger() {
  const lines = [];
  const rec = (level) => (...args) => lines.push({ level, text: JSON.stringify(args) });
  return { lines, info: rec('info'), warn: rec('warn'), error: rec('error'), debug: rec('debug') };
}
function assertNoSecrets(log) {
  const all = log.lines.map((l) => l.text).join('\n');
  for (const k of [OLD, NEW]) for (const v of Object.values(k)) assert.ok(!all.includes(v), 'secret in log');
}

const json = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); return true; };

describe('rekey: validation of the new gateway.env', () => {
  it('accepts a complete gateway.env with 32-byte base64 keys', () => {
    const cfg = validateRekeyEnv(env(NEW));
    assert.equal(cfg.apiToken, NEW.api);
    assert.equal(cfg.wg.presharedKey, NEW.psk);
    assert.ok(isWgKey(NEW.priv));
  });

  it('rejects missing fields, bad keys and bad tokens – naming fields, never values', () => {
    const cases = [
      [env({ ...NEW, psk: '' }), /missing: WG_PRESHARED_KEY/],
      [env(NEW).replace(/^GC_GATEWAY_TOKEN=.*$/m, ''), /missing: GC_GATEWAY_TOKEN/],
      [env({ ...NEW, priv: Buffer.alloc(16, 4).toString('base64') }), /not a WireGuard key: WG_PRIVATE_KEY/],
      [env({ ...NEW, pub: 'not-base64-at-all' }), /not a WireGuard key: WG_PUBLIC_KEY/],
      [env({ ...NEW, api: 'gc_gw_short' }), /invalid: GC_API_TOKEN/],
      ['', /envContent empty/],
      [null, /envContent empty/],
    ];
    for (const [content, re] of cases) {
      assert.throws(() => validateRekeyEnv(content), (err) => {
        assert.match(err.message, re);
        assert.ok(!err.message.includes(NEW.priv) && !err.message.includes('gc_gw_short'));
        return true;
      });
    }
  });

  it('keeps local entries the server does not send', () => {
    const merged = mergeLocalEntries(env(OLD, { extra: ['GC_HOSTNAME=gw-keller', 'GC_LAN_PROBE_TARGET=192.168.1.1:80'] }), env(NEW));
    assert.match(merged, /^GC_HOSTNAME=gw-keller$/m);
    assert.match(merged, /^GC_LAN_PROBE_TARGET=192\.168\.1\.1:80$/m);
    assert.match(merged, new RegExp(`^WG_PRIVATE_KEY=${NEW.priv.replace(/[+/=]/g, '\\$&')}$`, 'm'));
    assert.ok(!merged.includes(OLD.priv), 'old key not kept');
    assert.equal(mergeLocalEntries(env(OLD), env(NEW)), env(NEW));
  });
});

describe('rekey: POST /api/v1/gateway/rekey', () => {
  let srv;
  let respond;
  before(async () => {
    srv = await startFakePairServer({ handler: (req, res, body) => respond(req, res, body) });
  });
  after(() => srv.close());
  const call = () => requestRekey({ serverUrl: `https://127.0.0.1:${srv.port}`, apiToken: OLD.api, tls: srv.tls });
  async function errOf(p) {
    try { await p; } catch (err) { assert.ok(err instanceof RekeyError, err.stack); return err; }
    assert.fail('no error');
  }

  it('200: sends the old token with an empty body over verified TLS, returns envContent', async () => {
    respond = (req, res) => json(res, 200, { ok: true, envContent: env(NEW) });
    const r = await call();
    assert.equal(r.envContent, env(NEW));
    const req = srv.requests.at(-1);
    assert.equal(req.method, 'POST');
    assert.equal(req.url, REKEY_PATH);
    assert.deepEqual(req.body, {});
  });

  it('maps 409 / 500 / 401 / 403 to fixed reasons', async () => {
    respond = (req, res) => json(res, 409, { ok: false, error: 'no_rekey_pending' });
    assert.equal((await errOf(call())).code, 'no_rekey_pending');
    respond = (req, res) => json(res, 500, { ok: false, error: 'wg_write_failed' });
    assert.equal((await errOf(call())).code, 'wg_write_failed');
    respond = (req, res) => json(res, 500, { ok: false, error: 'rekey_failed' });
    assert.equal((await errOf(call())).code, 'rekey_failed');
    respond = (req, res) => json(res, 403, { ok: false, error: 'invalid_token' });
    const e = await errOf(call());
    assert.equal(e.code, 'rejected');
    assert.equal(e.detail, 'invalid_token');
    respond = (req, res) => json(res, 502, {});
    assert.equal((await errOf(call())).code, 'server_error');
    respond = (req, res) => json(res, 200, { ok: true });
    const sw = await errOf(call());
    assert.equal(sw.code, 'bad_response');
    assert.equal(sw.switched, true, '200 means the server switched');
  });

  it('never sends the token without verified TLS', async () => {
    const n = srv.requests.length;
    respond = (req, res) => json(res, 200, { ok: true, envContent: env(NEW) });
    assert.equal((await errOf(requestRekey({ serverUrl: `https://127.0.0.1:${srv.port}`, apiToken: OLD.api }))).code, 'unreachable');
    assert.equal((await errOf(requestRekey({ serverUrl: `http://127.0.0.1:${srv.port}`, apiToken: OLD.api }))).code, 'insecure_server');
    assert.equal(srv.requests.length, n);
  });

  it('keeps a path prefix of the server address', async () => {
    let seen = null;
    const post = async (o) => { seen = o; return { status: 200, text: JSON.stringify({ ok: true, envContent: 'x' }) }; };
    await requestRekey({ serverUrl: 'https://gate.example.test:8443/gc/', apiToken: OLD.api, post });
    assert.equal(seen.path, '/gc/api/v1/gateway/rekey');
    assert.equal(seen.port, 8443);
    assert.equal(seen.headers.Authorization, `Bearer ${OLD.api}`);
  });
});

describe('rekey: manager', () => {
  let dir;
  let envPath;
  let clock;
  let log;
  let restarts;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-rekey-'));
    envPath = path.join(dir, 'gateway.env');
    fs.writeFileSync(envPath, env(OLD, { extra: ['GC_HOSTNAME=gw-keller'] }), { mode: 0o600 });
    clock = 1_000_000;
    log = captureLogger();
    restarts = 0;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function mgr(overrides = {}) {
    return createRekeyManager({
      envPath,
      getConfig: () => ({ serverUrl: 'https://gate.example.test', apiToken: OLD.api }),
      logger: log,
      onRestart: () => { restarts += 1; },
      now: () => clock,
      writeRetryBaseMs: 5,
      writeRetryMaxMs: 20,
      ...overrides,
    });
  }

  it('200: replaces gateway.env atomically (0600, local entries kept) and restarts', async () => {
    const calls = [];
    const m = mgr({ request: async (p) => { calls.push(p); return { envContent: env(NEW) }; } });
    const r = await m.signal('heartbeat');
    assert.deepEqual(r, { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].apiToken, OLD.api);
    const written = fs.readFileSync(envPath, 'utf8');
    assert.ok(written.startsWith(env(NEW)));
    assert.match(written, /^GC_HOSTNAME=gw-keller$/m);
    assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir), ['gateway.env'], 'no temporary file left');
    assert.equal(restarts, 1);
    assert.equal(m.state().state, 'done');
    // weitere Signale bis zum Neustart: wirkungslos
    await m.signal('config_check');
    assert.equal(calls.length, 1);
    assertNoSecrets(log);
  });

  it('only one fetch at a time, repeated signals are idempotent', async () => {
    let calls = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const m = mgr({ request: async () => { calls += 1; await gate; return { envContent: env(NEW) }; } });
    const a = m.signal('config');
    const b = m.signal('heartbeat');
    const c = m.signal('push');
    assert.equal(a, b);
    assert.equal(b, c);
    release();
    await Promise.all([a, b, c]);
    assert.equal(calls, 1);
    assert.equal(restarts, 1);
  });

  it('409 no_rekey_pending: nothing written, no restart, next signal fetches again', async () => {
    let calls = 0;
    const m = mgr({ request: async () => { calls += 1; throw new RekeyError('no_rekey_pending', { status: 409 }); } });
    assert.equal((await m.signal('heartbeat')).reason, 'no_rekey_pending');
    assert.equal(fs.readFileSync(envPath, 'utf8'), env(OLD, { extra: ['GC_HOSTNAME=gw-keller'] }));
    assert.equal(restarts, 0);
    assert.equal(m.state().state, 'idle');
    await m.signal('heartbeat');
    assert.equal(calls, 2);
  });

  for (const code of ['wg_write_failed', 'rekey_failed', 'unreachable']) {
    it(`500 ${code}: old env stays, retries only after a growing backoff`, async () => {
      let calls = 0;
      const m = mgr({ backoffBaseMs: 30_000, backoffMaxMs: 300_000, request: async () => { calls += 1; throw new RekeyError(code, { status: 500 }); } });
      assert.equal((await m.signal('heartbeat')).reason, code);
      assert.equal(m.state().nextAttemptAt, clock + 30_000);
      assert.equal((await m.signal('heartbeat')).reason, 'backoff');
      assert.equal(calls, 1);
      clock += 30_000;
      await m.signal('heartbeat');
      assert.equal(calls, 2);
      assert.equal(m.state().nextAttemptAt, clock + 60_000, 'backoff doubles');
      assert.equal(fs.readFileSync(envPath, 'utf8'), env(OLD, { extra: ['GC_HOSTNAME=gw-keller'] }));
      assert.equal(restarts, 0);
    });
  }

  it('config not writable: does not fetch, capability "rekey" missing, config_writable false', async () => {
    let calls = 0;
    const m = mgr({ replaceable: () => false, request: async () => { calls += 1; return { envContent: env(NEW) }; } });
    const t = m.telemetry({ capabilities: ['setup-page'] });
    assert.equal(t.config_writable, false);
    assert.ok(!t.capabilities.includes('rekey'));
    assert.equal((await m.signal('heartbeat')).reason, 'config_readonly');
    assert.equal(calls, 0);
  });

  it('config writable and HTTPS: capability "rekey" and config_writable true (once)', () => {
    const m = mgr({ replaceable: () => true });
    const t = m.telemetry({ capabilities: ['setup-page'] });
    assert.equal(t.config_writable, true);
    assert.deepEqual(t.capabilities, ['setup-page', 'rekey']);
    m.telemetry(t);
    assert.equal(t.capabilities.filter((c) => c === 'rekey').length, 1);
    const plain = mgr({ replaceable: () => true, getConfig: () => ({ serverUrl: 'http://10.0.0.1', apiToken: OLD.api }) }).telemetry({ capabilities: [] });
    assert.ok(!plain.capabilities.includes('rekey'), 'no automatic path without HTTPS');
  });

  it('honest writability check: real write probe, read-only folder and single-file mount', () => {
    assert.equal(envReplaceable(envPath), true);
    assert.deepEqual(fs.readdirSync(dir), ['gateway.env'], 'probe file removed');
    assert.equal(envReplaceable(envPath, { writable: () => false }), false);
    const fsImpl = { ...fs, statSync: (p) => ({ dev: p === envPath ? 2 : 1 }) };
    assert.equal(envReplaceable(envPath, { fsImpl, writable: () => true }), false, 'bind-mounted file cannot be renamed over');
  });

  it('write fails after 200: keeps the env in memory, retries loudly, then restarts', async () => {
    let fails = 2;
    const writes = [];
    const realWrite = require('../src/setup/pairing').writeEnvAtomic;
    const m = mgr({
      request: async () => ({ envContent: env(NEW) }),
      writeEnv: (p, c) => { writes.push(c); if (fails-- > 0) { const e = new Error('disk full'); e.code = 'ENOSPC'; throw e; } realWrite(p, c); },
    });
    const r = await m.signal('heartbeat');
    assert.equal(r.reason, 'write_failed');
    assert.equal(m.state().state, 'writing');
    assert.equal(m.state().pending, true);
    // Signale während der Wiederholungen holen nichts erneut (das alte Token gilt nicht mehr)
    assert.equal((await m.signal('heartbeat')).reason, 'state_writing');
    for (let i = 0; i < 50 && m.state().state !== 'done'; i++) await new Promise((res) => setTimeout(res, 10));
    assert.equal(m.state().state, 'done');
    assert.equal(writes.length, 3);
    assert.ok(fs.readFileSync(envPath, 'utf8').startsWith(env(NEW)));
    assert.equal(restarts, 1);
    const errors = log.lines.filter((l) => l.level === 'error');
    assert.equal(errors.length, 2);
    assert.match(errors[0].text, /locked out/);
    assertNoSecrets(log);
  });

  it('write fails after 200 and gateway.env is replaced meanwhile (setup code): keeps that one', async () => {
    const m = mgr({
      request: async () => ({ envContent: env(NEW) }),
      writeEnv: () => { throw Object.assign(new Error('ro'), { code: 'EROFS' }); },
      writeRetryBaseMs: 30,
    });
    await m.signal('heartbeat');
    const paired = env({ ...NEW, api: 'gc_gw_' + 'e'.repeat(64) });
    fs.writeFileSync(envPath, paired);
    for (let i = 0; i < 50 && m.state().state === 'writing'; i++) await new Promise((res) => setTimeout(res, 10));
    assert.equal(m.state().state, 'failed');
    assert.equal(m.state().lastReason, 'env_changed');
    assert.equal(fs.readFileSync(envPath, 'utf8'), paired);
    assert.equal(restarts, 0);
  });

  it('stop() makes a last write attempt for a pending env', async () => {
    let fail = true;
    const realWrite = require('../src/setup/pairing').writeEnvAtomic;
    const m = mgr({
      request: async () => ({ envContent: env(NEW) }),
      writeEnv: (p, c) => { if (fail) throw new Error('busy'); realWrite(p, c); },
      writeRetryBaseMs: 60_000,
    });
    await m.signal('heartbeat');
    fail = false;
    m.stop();
    assert.ok(fs.readFileSync(envPath, 'utf8').startsWith(env(NEW)));
  });

  it('invalid envContent after 200: not written, no restart, no further fetch (fallback: setup code)', async () => {
    let calls = 0;
    const m = mgr({ request: async () => { calls += 1; return { envContent: env({ ...NEW, psk: '' }) }; } });
    assert.equal((await m.signal('heartbeat')).reason, 'invalid_env');
    assert.equal(fs.readFileSync(envPath, 'utf8'), env(OLD, { extra: ['GC_HOSTNAME=gw-keller'] }));
    assert.equal(restarts, 0);
    assert.equal(m.state().state, 'failed');
    await m.signal('heartbeat');
    assert.equal(calls, 1);
    assert.ok(!m.telemetry({ capabilities: [] }).capabilities.includes('rekey'));
    assertNoSecrets(log);
  });

  it('end to end against a test server: old token sent, new env stored', async () => {
    const srv = await startFakePairServer({ handler: (req, res) => json(res, 200, { ok: true, envContent: env(NEW, { serverUrl: `https://127.0.0.1:${req.socket.localPort}` }) }) });
    try {
      const m = mgr({ getConfig: () => ({ serverUrl: `https://127.0.0.1:${srv.port}`, apiToken: OLD.api }), tls: srv.tls });
      assert.deepEqual(await m.signal('push'), { ok: true });
      assert.equal(srv.requests.at(-1).url, REKEY_PATH);
      assert.match(fs.readFileSync(envPath, 'utf8'), new RegExp(`^GC_API_TOKEN=${NEW.api}$`, 'm'));
      assert.equal(restarts, 1);
      assertNoSecrets(log);
    } finally { await srv.close(); }
  });
});

describe('rekey: signal on all paths', () => {
  function fakeStore(hash = null) {
    return { currentHash: hash, replaced: [], replaceConfig(cfg, h) { this.replaced.push({ cfg, h }); this.currentHash = h; } };
  }
  const getConfig = () => ({ serverUrl: 'https://gate.example.test', apiToken: OLD.api });

  it('config check: 200 with the same hash and rekey → signal, no full pull', async () => {
    const signals = [];
    let pulls = 0;
    const fetcher = createConfigFetcher({
      store: fakeStore('sha256:1'), getConfig, computeHash: () => 'sha256:1',
      checkHash: async () => ({ changed: false, hash: 'sha256:1', rekey: true }),
      fetchConfig: async () => { pulls += 1; return {}; },
      onRekey: (s) => { signals.push(s); },
    });
    assert.deepEqual(await fetcher(), { changed: false });
    assert.deepEqual(signals, ['config_check']);
    assert.equal(pulls, 0);
  });

  it('config pull: rekey → signal; the field is neither config nor hashed', async () => {
    const signals = [];
    const store = fakeStore();
    let hashed = null;
    const fetcher = createConfigFetcher({
      store, getConfig,
      checkHash: async () => assert.fail('no check without hash'),
      fetchConfig: async () => ({ routes: [], l4_routes: [], config_hash: 'sha256:2', rekey: true }),
      computeHash: (body) => { hashed = body; return 'sha256:2'; },
      onRekey: (s) => { signals.push(s); },
    });
    await fetcher();
    assert.deepEqual(signals, ['config']);
    assert.deepEqual(hashed, { routes: [], l4_routes: [] });
    assert.deepEqual(store.replaced[0].cfg, { routes: [], l4_routes: [] });
  });

  it('a failing rekey signal never breaks the poll', async () => {
    const fetcher = createConfigFetcher({
      store: fakeStore('h'), getConfig, computeHash: () => 'h',
      checkHash: async () => ({ changed: false, hash: 'h', rekey: true }),
      fetchConfig: async () => ({}),
      onRekey: () => { throw new Error('boom'); },
    });
    assert.deepEqual(await fetcher(), { changed: false });
    const fetcher2 = createConfigFetcher({
      store: fakeStore('h'), getConfig, computeHash: () => 'h',
      checkHash: async () => ({ changed: false, hash: 'h', rekey: true }),
      fetchConfig: async () => ({}),
      onRekey: async () => { throw new Error('boom'); },
    });
    assert.deepEqual(await fetcher2(), { changed: false });
  });

  async function withHttp(handler, fn) {
    const server = http.createServer(handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
  }

  it('GET /config/check: 200 with the same hash and rekey is no config change', async () => {
    await withHttp((req, res) => json(res, 200, { config_hash: 'sha256:a', rekey: true }), async (url) => {
      assert.deepEqual(await checkHash({ serverUrl: url, apiToken: OLD.api, hash: 'sha256:a' }), { changed: false, hash: 'sha256:a', rekey: true });
      assert.deepEqual(await checkHash({ serverUrl: url, apiToken: OLD.api, hash: 'sha256:b' }), { changed: true, hash: 'sha256:a', rekey: true });
    });
    await withHttp((req, res) => json(res, 200, { config_hash: 'sha256:a' }), async (url) => {
      assert.deepEqual(await checkHash({ serverUrl: url, apiToken: OLD.api, hash: 'sha256:b' }), { changed: true, hash: 'sha256:a', rekey: false });
    });
  });

  it('heartbeat answer { ok: true, rekey: true } → result.rekey', async () => {
    await withHttp((req, res) => { req.resume(); req.on('end', () => json(res, 200, { ok: true, rekey: true })); }, async (url) => {
      const r = await sendHeartbeat({ serverUrl: url, apiToken: OLD.api, health: {} });
      assert.equal(r.ok, true);
      assert.equal(r.rekey, true);
    });
    await withHttp((req, res) => { req.resume(); req.on('end', () => json(res, 200, { ok: true })); }, async (url) => {
      assert.equal((await sendHeartbeat({ serverUrl: url, apiToken: OLD.api, health: {} })).rekey, false);
    });
  });

  it('config-changed push → immediate poll → signal', async () => {
    const signals = [];
    const poller = new Poller({
      intervalMs: 999_999,
      debounceMs: 0,
      fetcher: createConfigFetcher({
        store: fakeStore('h'), getConfig, computeHash: () => 'h',
        checkHash: async () => ({ changed: false, hash: 'h', rekey: true }),
        fetchConfig: async () => ({}),
        onRekey: (s) => { signals.push(s); },
      }),
    });
    const app = express();
    app.use('/api', createConfigChangedRouter({ poller }));
    await withHttp(app, async (url) => {
      const res = await fetch(`${url}/api/config-changed`, { method: 'POST' });
      assert.equal(res.status, 200);
      for (let i = 0; i < 50 && !signals.length; i++) await new Promise((r) => setTimeout(r, 10));
    });
    poller.stop();
    assert.deepEqual(signals, ['config_check']);
  });
});
