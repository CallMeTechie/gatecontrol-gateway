'use strict';

// Server-Zertifikat des Modus direct (docs/feature-con10er-integration.md, 6.2).
//
//   POST <GC_SERVER_URL>/api/v1/gateway/cert   Authorization: Bearer gc_gw_…
//   {"csr":"PEM"}  →  {"cert":"PEM","ca":"PEM","not_after":"ISO"}
//
// Schlüssel (ECDSA P-256) beim ersten Start selbst erzeugen und in <dir>/key.pem
// (0600) behalten; Zertifikat und CA daneben. Laufzeit 90 Tage, Erneuerung ab
// RENEW_BEFORE_DAYS Rest. Die Antwort wird geprüft (passt zum Schlüssel, von
// der gelieferten CA ausgestellt), bevor sie die alte ersetzt.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const axios = require('axios');
const logger = require('../logger');
const { generateKey, buildCsr } = require('./csr');

const CERT_PATH = '/api/v1/gateway/cert';
const RENEW_BEFORE_DAYS = 30;
const CHECK_INTERVAL_MS = 6 * 3600_000;
const RETRY_MS = 60_000;
const DAY_MS = 86_400_000;

const httpAgent = new http.Agent({ keepAlive: false });
const httpsAgent = new https.Agent({ keepAlive: false });

async function postCsr({ serverUrl, apiToken, csr }) {
  const res = await axios.post(`${serverUrl}${CERT_PATH}`, { csr }, {
    headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
    timeout: 15_000,
    httpAgent,
    httpsAgent,
  });
  return res.data;
}

function writeAtomic(file, content, mode) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, file);
}

/** Geprüfte Zugangsdaten oder Fehler: Zertifikat passt zum Schlüssel und ist von `ca` ausgestellt. */
function validateCreds({ key, cert, ca }) {
  const x = new crypto.X509Certificate(cert);
  const c = new crypto.X509Certificate(ca);
  if (!x.checkPrivateKey(crypto.createPrivateKey(key))) throw new Error('certificate does not match the key');
  if (!x.checkIssued(c) || !x.verify(c.publicKey)) throw new Error('certificate not issued by the delivered CA');
  return { notAfter: new Date(x.validTo), fingerprint256: x.fingerprint256 };
}

class DirectCertManager {
  /**
   * @param {{ dir: string, getConfig: () => { serverUrl: string, apiToken: string },
   *   request?: Function, now?: () => number, onChange?: (creds: object) => void,
   *   renewBeforeDays?: number, checkIntervalMs?: number, retryMs?: number }} opts
   */
  constructor({ dir, getConfig, request = postCsr, now = Date.now, onChange = null, renewBeforeDays = RENEW_BEFORE_DAYS, checkIntervalMs = CHECK_INTERVAL_MS, retryMs = RETRY_MS }) {
    this.dir = dir;
    this._getConfig = getConfig;
    this._request = request;
    this._now = now;
    this._onChange = onChange;
    this._renewMs = renewBeforeDays * DAY_MS;
    this._checkIntervalMs = checkIntervalMs;
    this._retryMs = retryMs;
    this._timer = null;
    this._creds = null;
    this._state = 'none';
    this._lastError = null;
  }

  _file(name) { return path.join(this.dir, name); }

  /** Schlüssel laden oder einmal erzeugen (0600). */
  _key() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try { return fs.readFileSync(this._file('key.pem'), 'utf8'); } catch (_e) { /* neu */ }
    const key = generateKey();
    writeAtomic(this._file('key.pem'), key, 0o600);
    logger.info('direct: new gateway key generated (it never leaves this gateway)');
    return key;
  }

  _load(key) {
    try {
      const cert = fs.readFileSync(this._file('cert.pem'), 'utf8');
      const ca = fs.readFileSync(this._file('ca.pem'), 'utf8');
      const info = validateCreds({ key, cert, ca });
      return { key, cert, ca, ...info };
    } catch (_e) {
      return null;
    }
  }

  needsRenewal(creds = this._creds) {
    return !creds || creds.notAfter.getTime() - this._now() < this._renewMs;
  }

  /** Zertifikat sicherstellen (laden, sonst/bei < 30 Tagen Rest anfordern). → creds */
  async ensure() {
    const key = this._key();
    if (!this._creds) this._creds = this._load(key);
    if (!this.needsRenewal()) { this._state = 'valid'; return this._creds; }
    const { serverUrl, apiToken } = this._getConfig();
    const data = await this._request({ serverUrl, apiToken, csr: buildCsr({ keyPem: key }) });
    if (!data || typeof data.cert !== 'string' || typeof data.ca !== 'string') throw new Error('bad response from the server');
    const info = validateCreds({ key, cert: data.cert, ca: data.ca });
    writeAtomic(this._file('cert.pem'), data.cert, 0o644);
    writeAtomic(this._file('ca.pem'), data.ca, 0o644);
    const renewed = !!this._creds;
    this._creds = { key, cert: data.cert, ca: data.ca, ...info };
    this._state = 'valid';
    this._lastError = null;
    logger.info({ notAfter: info.notAfter.toISOString(), renewed }, 'direct: certificate stored');
    if (this._onChange) { try { this._onChange(this._creds); } catch (err) { logger.warn({ err: err.message }, 'direct: certificate change not applied'); } }
    return this._creds;
  }

  /** Regelmäßig prüfen; schlägt es fehl, nach retryMs erneut. */
  start() {
    const tick = async () => {
      let delay = this._checkIntervalMs;
      try { await this.ensure(); } catch (err) {
        this._lastError = String(err.message || err).slice(0, 120);
        this._state = this._creds ? 'renew_failed' : 'missing';
        logger.warn({ err: this._lastError, status: err.response?.status }, 'direct: certificate request failed — retrying');
        delay = this._retryMs;
      }
      this._timer = setTimeout(tick, delay);
      if (this._timer.unref) this._timer.unref();
    };
    this._timer = setTimeout(tick, this._checkIntervalMs);
    if (this._timer.unref) this._timer.unref();
  }

  stop() { if (this._timer) clearTimeout(this._timer); this._timer = null; }

  creds() { return this._creds; }

  telemetry() {
    const c = this._creds;
    return {
      state: this._state,
      not_after: c ? c.notAfter.toISOString() : null,
      days_left: c ? Math.floor((c.notAfter.getTime() - this._now()) / DAY_MS) : null,
      error: this._lastError,
    };
  }
}

module.exports = { DirectCertManager, postCsr, validateCreds, RENEW_BEFORE_DAYS, CERT_PATH };
