'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const logger = require('../src/logger');

describe('logger', () => {
  it('exposes pino log levels', () => {
    assert.ok(typeof logger.info === 'function');
    assert.ok(typeof logger.warn === 'function');
    assert.ok(typeof logger.error === 'function');
    assert.ok(typeof logger.debug === 'function');
  });

  it('has a child() for sub-loggers', () => {
    const child = logger.child({ module: 'test' });
    assert.ok(typeof child.info === 'function');
  });

  it('redacts WireGuard keys and pairing secrets', () => {
    const pino = require('pino');
    const lines = [];
    const sink = { write: (l) => lines.push(l) };
    const log = pino({ redact: logger.redactPaths }, sink);
    const SECRET = 'DUMMY-not-a-real-key'; // Platzhalter, kein echter Schlüssel
    log.info({
      privateKey: SECRET,
      wg: { privateKey: SECRET, presharedKey: SECRET, publicKey: 'pub' },
      config: { wg: { privateKey: SECRET, presharedKey: SECRET } },
      env: { WG_PRIVATE_KEY: SECRET, WG_PRESHARED_KEY: SECRET },
      peer: { private_key: SECRET, preshared_key: SECRET },
      res: { envContent: `WG_PRIVATE_KEY=${SECRET}` },
      cert: { key_pem: SECRET },
    }, 'paired');
    assert.equal(lines.length, 1);
    assert.ok(!lines[0].includes(SECRET), lines[0]);
    const out = JSON.parse(lines[0]);
    assert.equal(out.wg.privateKey, '[Redacted]');
    assert.equal(out.wg.publicKey, 'pub');
    assert.equal(out.config.wg.presharedKey, '[Redacted]');
    assert.equal(out.env.WG_PRESHARED_KEY, '[Redacted]');
  });

  it('redacts the gateway tokens (pairing and key rotation)', () => {
    const pino = require('pino');
    const lines = [];
    const log = pino({ redact: logger.redactPaths }, { write: (l) => lines.push(l) });
    const SECRET = 'DUMMY-not-a-real-token'; // Platzhalter
    log.info({
      apiToken: SECRET,
      config: { apiToken: SECRET, gatewayToken: SECRET },
      env: { GC_API_TOKEN: SECRET, GC_GATEWAY_TOKEN: SECRET },
      req: { headers: { Authorization: `Bearer ${SECRET}` } },
    }, 'rekey');
    assert.ok(!lines[0].includes(SECRET), lines[0]);
  });

  it('keeps the previously redacted fields', () => {
    for (const p of ['*.password', '*.token', '*.api_token', '*.push_token', '*.authorization']) {
      assert.ok(logger.redactPaths.includes(p), p);
    }
  });
});
