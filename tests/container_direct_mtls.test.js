'use strict';

// Modus direct (docs/feature-con10er-integration.md, 6.2 und 8): TLS 1.3 mit
// Pflicht-Client-Zertifikat der Gateway-CA (CN gatecontrol), SNI-Demux für
// http/api/l4-<id>.gw.internal; ohne Zertifikat, mit fremder CA oder falschem
// CN abgelehnt. Dazu Schlüssel/CSR/Erneuerung des Gateway-Zertifikats.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { makeCa, issueWithKey, signCsr } = require('./helpers/gatewayCa');
const { createDirectListener, classifySni } = require('../src/core/transport/direct');
const { generateKey, buildCsr } = require('../src/core/transport/csr');
const { DirectCertManager, validateCreds } = require('../src/core/transport/certManager');
const { Router } = require('../src/core/proxy/router');
const { createHttpProxy } = require('../src/core/proxy/http');

const allowLocal = { check: async (h) => ({ ok: true, address: h === 'svc' ? '127.0.0.1' : h }) };

describe('SNI classification', () => {
  it('maps the three name kinds and refuses everything else', () => {
    assert.deepEqual(classifySni('http.gw.internal'), { kind: 'http' });
    assert.deepEqual(classifySni('API.GW.INTERNAL'), { kind: 'api' });
    assert.deepEqual(classifySni('l4-301.gw.internal'), { kind: 'l4', routeId: 301 });
    for (const n of ['', null, 'gw.internal', 'l4-.gw.internal', 'l4-1.gw.internal.evil', 'x.http.gw.internal', 'l4-abc.gw.internal']) {
      assert.equal(classifySni(n), null, String(n));
    }
  });
});

describe('direct transport: mTLS listener with SNI demux', () => {
  const ca = makeCa();
  const otherCa = makeCa('Some Other CA');
  const gwKey = generateKey();
  const server = { key: gwKey, cert: signCsr(ca, buildCsr({ keyPem: gwKey })), ca: ca.cert };
  const goodClient = issueWithKey(ca, { cn: 'gatecontrol' });
  const wrongCnClient = issueWithKey(ca, { cn: 'not-gatecontrol' });
  const foreignClient = issueWithKey(otherCa, { cn: 'gatecontrol' });
  let backend; let tcpEcho; let httpProxy; let apiServer; let direct; let port;

  before(async () => {
    backend = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.end(`backend ${req.headers.host} ${req.url}`); });
    await new Promise((r) => backend.listen(0, '127.0.0.1', r));
    tcpEcho = net.createServer((s) => s.pipe(s));
    await new Promise((r) => tcpEcho.listen(0, '127.0.0.1', r));
    const router = new Router();
    router.setRoutes([{ id: 1, domain: 'shop.example.de', target_lan_host: 'svc', target_lan_port: backend.address().port }]);
    httpProxy = createHttpProxy({ router, hostGuard: allowLocal });
    const app = express();
    app.get('/api/status', (req, res) => res.json({ ok: true, from: 'api' }));
    apiServer = http.createServer(app);
    const l4 = { 301: { target_lan_host: 'svc', target_lan_port: tcpEcho.address().port } };
    direct = createDirectListener({ creds: server, httpServer: httpProxy, apiServer, l4Route: (id) => l4[id] || null, hostGuard: allowLocal });
    port = (await direct.listen(0, '127.0.0.1')).port;
  });
  after(async () => { await direct.close(); backend.close(); tcpEcho.close(); });

  function connect({ servername, client, minVersion }) {
    return new Promise((resolve) => {
      const s = tls.connect({
        host: '127.0.0.1', port, servername, ca: ca.cert, ...(client || {}), minVersion,
        checkServerIdentity: () => undefined,
      });
      let data = '';
      let secure = false;
      s.on('secureConnect', () => { secure = true; });
      s.on('data', (d) => { data += d; });
      s.on('error', (err) => resolve({ secure, err, data, socket: s }));
      s.on('close', () => resolve({ secure, data, socket: s }));
      s.setTimeout(3000, () => s.destroy());
      s.once('secureConnect', () => {
        if (servername === 'http.gw.internal') s.write('GET /x HTTP/1.1\r\nHost: shop.example.de\r\nConnection: close\r\n\r\n');
        else if (servername === 'api.gw.internal') s.write('GET /api/status HTTP/1.1\r\nHost: api\r\nConnection: close\r\n\r\n');
        else if (servername && servername.startsWith('l4-')) { s.write('ping'); setTimeout(() => s.end(), 200); }
      });
    });
  }

  it('http.gw.internal → HTTP proxy (Host header = route domain)', async () => {
    const r = await connect({ servername: 'http.gw.internal', client: goodClient });
    assert.match(r.data, /^HTTP\/1\.1 200/);
    assert.match(r.data, /backend shop\.example\.de \/x/);
  });

  it('api.gw.internal → management API', async () => {
    const r = await connect({ servername: 'api.gw.internal', client: goodClient });
    assert.match(r.data, /"from":"api"/);
  });

  it('l4-<routeId>.gw.internal → TCP forward to the route target', async () => {
    const r = await connect({ servername: 'l4-301.gw.internal', client: goodClient });
    assert.equal(r.data, 'ping');
  });

  it('unknown SNI or unknown L4 route → closed without data', async () => {
    for (const sni of ['other.gw.internal', 'l4-999.gw.internal']) {
      const r = await connect({ servername: sni, client: goodClient });
      assert.equal(r.data, '', sni);
    }
  });

  // TLS 1.3: der Client sieht das Ablehnen seines Zertifikats erst nach seinem
  // Handshake (Alarm oder Schließen) – entscheidend ist: keine Antwort, Server zählt ab
  it('without a client certificate → refused', async () => {
    const before = direct.stats().rejected;
    const r = await connect({ servername: 'http.gw.internal' });
    assert.equal(r.data, '');
    assert.ok(direct.stats().rejected > before, 'server refused the handshake');
  });

  it('with a certificate of another CA → refused', async () => {
    const before = direct.stats().rejected;
    const r = await connect({ servername: 'http.gw.internal', client: foreignClient });
    assert.equal(r.data, '');
    assert.ok(direct.stats().rejected > before, 'server refused the handshake');
  });

  it('with a certificate of the right CA but CN other than gatecontrol → refused', async () => {
    const r = await connect({ servername: 'http.gw.internal', client: wrongCnClient });
    assert.equal(r.data, '');
    assert.ok(direct.stats().rejected >= 1);
  });

  it('TLS 1.2 is not accepted', async () => {
    const r = await new Promise((resolve) => {
      const s = tls.connect({ host: '127.0.0.1', port, servername: 'http.gw.internal', ca: ca.cert, ...goodClient, maxVersion: 'TLSv1.2', checkServerIdentity: () => undefined });
      s.on('secureConnect', () => { s.destroy(); resolve('connected'); });
      s.on('error', (err) => resolve(err.code || err.message));
    });
    assert.notEqual(r, 'connected');
  });

  it('a renewed certificate applies to new connections without restart', async () => {
    const k2 = server.key;
    const renewed = { key: k2, cert: signCsr(ca, buildCsr({ keyPem: k2 }), { days: 90 }), ca: ca.cert };
    direct.updateCreds(renewed);
    const fp = await new Promise((resolve) => {
      const s = tls.connect({ host: '127.0.0.1', port, servername: 'api.gw.internal', ca: ca.cert, ...goodClient, checkServerIdentity: () => undefined });
      s.on('secureConnect', () => { const f = s.getPeerCertificate().fingerprint256; s.destroy(); resolve(f); });
      s.on('error', () => resolve(null));
    });
    assert.equal(fp, new crypto.X509Certificate(renewed.cert).fingerprint256);
  });
});

describe('direct transport: gateway key, CSR and renewal', () => {
  const ca = makeCa();
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gc-direct-'));

  it('the CSR is a valid PKCS#10 with the SNI names (openssl, if installed)', (t) => {
    const csr = buildCsr({ keyPem: generateKey() });
    assert.match(csr, /^-----BEGIN CERTIFICATE REQUEST-----\n/);
    let out;
    try {
      out = execFileSync('openssl', ['req', '-noout', '-verify', '-text'], { input: csr, stdio: ['pipe', 'pipe', 'pipe'] }).toString();
    } catch (err) {
      if (err.code === 'ENOENT') { t.skip('openssl not installed'); return; }
      throw err;
    }
    assert.match(out, /DNS:http\.gw\.internal/);
    assert.match(out, /DNS:api\.gw\.internal/);
  });

  it('first start: key generated (0600), certificate requested with a CSR, stored', async () => {
    const dir = tmp();
    const calls = [];
    const m = new DirectCertManager({
      dir,
      getConfig: () => ({ serverUrl: 'https://gc.example', apiToken: 'gc_gw_x' }),
      request: async (req) => { calls.push(req); return { cert: signCsr(ca, req.csr), ca: ca.cert, not_after: 'x' }; },
    });
    const creds = await m.ensure();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].serverUrl, 'https://gc.example');
    assert.equal(calls[0].apiToken, 'gc_gw_x');
    assert.doesNotMatch(JSON.stringify(calls[0]), /PRIVATE KEY/, 'the key never leaves the gateway');
    assert.equal(fs.statSync(path.join(dir, 'key.pem')).mode & 0o777, 0o600);
    assert.ok(validateCreds(creds));
    // zweiter Start: lädt, fragt nicht erneut
    const m2 = new DirectCertManager({ dir, getConfig: () => ({}), request: async () => { throw new Error('must not be called'); } });
    const again = await m2.ensure();
    assert.equal(again.cert, creds.cert);
    assert.equal(m2.telemetry().state, 'valid');
  });

  it('renews when less than 30 days are left, keeps the key, reports the change', async () => {
    const dir = tmp();
    let days = 20;
    let changed = 0;
    const m = new DirectCertManager({
      dir,
      getConfig: () => ({ serverUrl: 'https://gc.example', apiToken: 't' }),
      request: async ({ csr }) => ({ cert: signCsr(ca, csr, { days }), ca: ca.cert }),
      onChange: () => { changed += 1; },
    });
    const first = await m.ensure();
    assert.equal(m.needsRenewal(), true, '20 days left → renew');
    days = 90;
    const second = await m.ensure();
    assert.notEqual(second.cert, first.cert);
    assert.equal(second.key, first.key);
    assert.equal(m.needsRenewal(), false);
    assert.equal(changed, 2);
    const third = await m.ensure();
    assert.equal(third.cert, second.cert, 'no request while more than 30 days are left');
  });

  it('refuses a certificate that does not match the key or the CA', async () => {
    const dir = tmp();
    const other = makeCa('other');
    const m = new DirectCertManager({
      dir,
      getConfig: () => ({ serverUrl: 'https://gc.example', apiToken: 't' }),
      request: async ({ csr }) => ({ cert: signCsr(other, csr), ca: ca.cert }),
    });
    await assert.rejects(() => m.ensure(), /not issued by the delivered CA/);
    const m2 = new DirectCertManager({
      dir,
      getConfig: () => ({ serverUrl: 'https://gc.example', apiToken: 't' }),
      request: async () => ({ cert: signCsr(ca, buildCsr({ keyPem: generateKey() })), ca: ca.cert }),
    });
    await assert.rejects(() => m2.ensure(), /does not match the key/);
    assert.equal(fs.existsSync(path.join(dir, 'cert.pem')), false);
  });
});
